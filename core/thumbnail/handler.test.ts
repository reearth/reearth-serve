import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { uploadAsset } from "../asset/usecase/upload";
import { uploadVersion } from "../asset/usecase/upload-version";
import type { Deps } from "../types";
import { handleThumbnailQueue } from "./handler";
import { PermanentThumbnailFailure } from "./port";
import { applyVerificationResult, newVerificationJob } from "../integrity/verification";
import type { AssetMetadata } from "../asset/model";
import { blobScope } from "../blob/model";
import { retryDelaySeconds } from "../extraction/backoff";
import { GIF, INLINE_ONLY, keys, message, jpegWithScans, png, put, SESSION, sha256, WITH_CONTAINER, world } from "../../runtime/node/thumbnail-fixture";

// A bundler turns these imports into compiled modules; here Node compiles them.
const wasm = vi.hoisted(() => async (path: string) => {
  const { readFile } = await import("node:fs/promises");
  return { default: await WebAssembly.compile(await readFile(`node_modules/@jsquash/${path}`)) };
});
vi.mock("../../node_modules/@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm", () => wasm("jpeg/codec/dec/mozjpeg_dec.wasm"));
vi.mock("../../node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm", () => wasm("png/codec/pkg/squoosh_png_bg.wasm"));
vi.mock("../../node_modules/@jsquash/webp/codec/dec/webp_dec.wasm", () => wasm("webp/codec/dec/webp_dec.wasm"));
vi.mock("../../node_modules/@jsquash/webp/codec/enc/webp_enc.wasm", () => wasm("webp/codec/enc/webp_enc.wasm"));
vi.mock("../../node_modules/@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm", () => wasm("resize/lib/resize/pkg/squoosh_resize_bg.wasm"));

beforeEach(() => {
  vi.stubGlobal("ImageData", class {
    constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Bytes = Uint8Array<ArrayBuffer>;
const file = (bytes: Bytes, type = "image/png", name = "a.png") => ({ name, type, size: bytes.length, body: new Blob([bytes]).stream() });

async function firstUpload(deps: Deps, bytes: Bytes, type?: string, name?: string) {
  const { asset } = await uploadAsset(deps.writes, deps.storage, file(bytes, type, name), 3600, deps.baseUrl, { sessionId: SESSION, access: "unset", blob: { refs: deps.blobRefs, scope: null } });
  return { asset, msg: message({ assetId: asset.id, sourceKey: `assets/${asset.id}/${asset.filename}`, contentType: asset.contentType, size: asset.size }) };
}

async function nextVersion(deps: Deps, assetId: string, bytes: Bytes) {
  const { version } = (await uploadVersion(deps.metadata, deps.writes, deps.storage, assetId, file(bytes), deps.baseUrl, { blob: { refs: deps.blobRefs, scope: null } }))!;
  return {
    version,
    msg: message({ assetId, versionId: version.id, sourceKey: `assets/${assetId}/v/${version.id}/${version.filename}`, contentType: version.contentType, size: version.size }),
  };
}

/** Stands in for the image that `container/thumbnail` tests on its own. */
function withContainer(deps: Deps, generateThumbnails: Deps["containers"]["generateThumbnails"]): Deps {
  return { ...deps, containers: { ...deps.containers, thumbnailGeneratorAvailable: true, generateThumbnails } };
}

describe("generation in process", () => {
  test("writes the sizes smaller than the source and marks the first upload's asset with them", async () => {
    const { deps } = world();
    const { asset, msg } = await firstUpload(deps, png(200, 100));
    const before = Date.now();
    await handleThumbnailQueue([msg], deps);

    expect(msg.outcome).toBe("ack");
    expect((await deps.storage.get(`assets/${asset.id}/_thumbs/xs.webp`))!.contentType).toBe("image/webp");
    expect(await keys(deps, `assets/${asset.id}/_thumbs/`)).toEqual(["sm", "xs"].map((s) => `assets/${asset.id}/_thumbs/${s}.webp`));
    const { thumbnails, ...rest } = (await deps.metadata.find(asset.id))!;
    expect(thumbnails).toEqual({ generatedAt: expect.any(Number), sizes: ["xs", "sm"] });
    expect(thumbnails!.generatedAt).toBeGreaterThanOrEqual(before);
    expect(rest).toMatchObject({ filename: "a.png", size: asset.size });
  });

  test("marks the version, not its asset, and running again overwrites the same keys", async () => {
    const { deps } = world();
    const { asset } = await firstUpload(deps, png(10, 10));
    const { version, msg } = await nextVersion(deps, asset.id, png(100, 100));
    await handleThumbnailQueue([msg], deps);
    const once = await keys(deps, `assets/${asset.id}/`);
    await handleThumbnailQueue([message(msg.body)], deps);

    expect(await keys(deps, `assets/${asset.id}/`)).toEqual(once);
    expect((await deps.versions.find(version.id))!.thumbnails!.sizes).toEqual(["xs"]);
    expect((await deps.metadata.find(asset.id))!.thumbnails).toBeUndefined();
  });

  test("decodes by the bytes, so a WebP uploaded as a PNG works", async () => {
    const { deps } = world();
    const { asset, msg } = await firstUpload(deps, png(80, 80));
    await handleThumbnailQueue([msg], deps);
    const webp = new Uint8Array(await new Response((await deps.storage.get(`assets/${asset.id}/_thumbs/xs.webp`))!.body).arrayBuffer());
    const mislabelled = await firstUpload(deps, webp);
    await handleThumbnailQueue([mislabelled.msg], deps);
    expect((await deps.metadata.find(mislabelled.asset.id))!.thumbnails!.sizes).toEqual(["xs"]);
  });
});

describe("permanent failures are acknowledged with one log line", () => {
  test.each([
    ["a GIF where no container exists", GIF, "image/gif", "GIF"],
    ["an undecodable source", png(10, 10).slice(0, 45), "image/png", "cannot be decoded"],
    ["a file that is no image", new Uint8Array(100), "image/png", "cannot be read"],
    ["a JPEG with too many scans", jpegWithScans(101), "image/jpeg", "100 scans"],
    ["a header over the pixel limit", png(1, 1, { width: 3000, height: 3000 }), "image/png", "pixels"],
  ])("%s", async (_, bytes, type, reason) => {
    const { deps } = world();
    const { asset, msg } = await firstUpload(deps, bytes, type);
    await handleThumbnailQueue([msg], deps);
    expect(msg.outcome).toBe("ack");
    expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringContaining(reason)]]);
    expect(console.error).not.toHaveBeenCalled();
    expect(await keys(deps, `assets/${asset.id}/_thumbs/`)).toEqual([]);
    expect((await deps.metadata.find(asset.id))!.thumbnails).toBeUndefined();
  });

  test.each([["readable", jpegWithScans(101)], ["unreadable", jpegWithScans(101, [0xff, 0x01])]])("a JPEG with too many scans and a %s header does not reach the container either", async (_, bytes) => {
    const calls: unknown[] = [];
    const deps = withContainer(world(WITH_CONTAINER).deps, async (params) => { calls.push(params); return { sizes: [] }; });
    const { msg } = await firstUpload(deps, bytes, "image/jpeg");
    await handleThumbnailQueue([msg], deps);
    expect([msg.outcome, calls]).toEqual(["ack", []]);
  });

  test("a source object that is gone", async () => {
    const { deps } = world();
    const { msg } = await firstUpload(deps, png(10, 10));
    await deps.storage.delete(msg.body.sourceKey);
    await handleThumbnailQueue([msg], deps);
    expect(msg.outcome).toBe("ack");
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("source file is gone"));
  });

  test("an archive uploaded with an image type", async () => {
    const { deps } = world();
    const { msg } = await firstUpload(deps, png(10, 10), "image/png", "a.zip");
    await handleThumbnailQueue([msg], deps);
    expect(msg.outcome).toBe("ack");
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("archive"));
  });
});

test("the reason in the log is one line, whatever an uploader wrote", async () => {
  const { deps } = world();
  const { asset, msg } = await firstUpload(deps, png(10, 10));
  const row = (await deps.metadata.find(asset.id))!;
  vi.spyOn(deps.metadata, "find").mockResolvedValue({ ...row, contentEncoding: "br\nNo thumbnails for other: x" });
  await handleThumbnailQueue([msg], deps);
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.not.stringContaining("\n"));
});

test("a message that names another asset's version makes nothing", async () => {
  const { deps } = world();
  const { asset } = await firstUpload(deps, png(10, 10));
  const { version } = await nextVersion(deps, asset.id, png(100, 100));
  const other = await firstUpload(deps, png(20, 20));
  const store = vi.spyOn(deps.storage, "put");
  await handleThumbnailQueue([message({ ...other.msg.body, versionId: version.id })], deps);
  expect(store).not.toHaveBeenCalled();
});

describe("the container", () => {
  test.each([
    ["more pixels than fit in process", png(1, 1, { width: 4000, height: 3000 })],
    ["dimensions that cannot be read", new Uint8Array(100)],
    ["a lossless WebP frame, whatever its size", new Uint8Array(Buffer.from("RIFF\0\0\0\0WEBPVP8L\x05\0\0\0\x2f\x09\x40\x02\0", "latin1"))],
  ])("gets an image with %s", async (_, bytes) => {
    const base = world(WITH_CONTAINER).deps;
    const { asset, msg } = await firstUpload(base, bytes);
    await handleThumbnailQueue([msg], withContainer(base, async () => ({ sizes: ["xs", "sm", "md", "lg"] })));
    expect((await base.metadata.find(asset.id))!.thumbnails!.sizes).toEqual(["xs", "sm", "md", "lg"]);
  });

  test("gets every GIF whatever its size, and its sizes become the marker", async () => {
    const base = world(WITH_CONTAINER).deps;
    const generate = vi.fn(async () => ({ sizes: ["xs" as const] }));
    const deps = withContainer(base, generate);
    const { asset, msg } = await firstUpload(deps, GIF, "image/gif");
    await handleThumbnailQueue([msg], deps);
    expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ assetId: asset.id, sourceKey: msg.body.sourceKey }));
    expect((await deps.metadata.find(asset.id))!.thumbnails!.sizes).toEqual(["xs"]);
  });

  test("a transient failure is retried and a permanent one is not", async () => {
    const base = world(WITH_CONTAINER).deps;
    const { msg } = await firstUpload(base, GIF, "image/gif");
    await handleThumbnailQueue([msg], withContainer(base, async () => { throw new Error("no instance available"); }));
    expect([msg.outcome, msg.delaySeconds]).toEqual(["retry", retryDelaySeconds(1)]);
    const third = { ...message(msg.body), attempts: 3 };
    await handleThumbnailQueue([third], withContainer(base, async () => { throw new Error("no instance available"); }));
    expect(third.delaySeconds).toBe(retryDelaySeconds(3));
    const again = message(msg.body);
    await handleThumbnailQueue([again], withContainer(base, async () => { throw new PermanentThumbnailFailure("not an image"); }));
    expect(again.outcome).toBe("ack");
  });

  test("a source replaced by a larger one after the upload is not read into memory", async () => {
    const base = world({ inline: { maxBytes: 1000, maxPixels: 1000 }, container: true }).deps;
    const generate = vi.fn(async () => ({ sizes: [] }));
    const { msg } = await firstUpload(base, png(10, 10));
    const larger = new Uint8Array(1001);
    larger.set(png(10, 10));
    await put(base, msg.body.sourceKey, larger);
    await handleThumbnailQueue([msg], withContainer(base, generate));
    expect(generate).toHaveBeenCalledOnce();
  });
});

describe("a delete that crosses the generation leaves nothing behind", () => {
  test.each(["asset", "version"] as const)("the %s was deleted before the message", async (kind) => {
    const { deps } = world();
    const { asset } = await firstUpload(deps, png(10, 10));
    const { version, msg } = await nextVersion(deps, asset.id, png(100, 100));
    await put(deps, `assets/${asset.id}/v/${version.id}/_thumbs/xs.webp`, GIF);
    if (kind === "asset") await deps.writes.deleteAsset({ asset });
    else await deps.versions.delete(version.id);
    await handleThumbnailQueue([msg], deps);
    expect(msg.outcome).toBe("ack");
    expect(await keys(deps, `assets/${asset.id}/v/${version.id}/_thumbs/`)).toEqual([]);
  });

  test("the first upload is deleted while its thumbnails are written, and its row stays gone", async () => {
    const { deps } = world();
    const { asset, msg } = await firstUpload(deps, png(200, 200));
    const original = deps.storage.put.bind(deps.storage);
    vi.spyOn(deps.storage, "put").mockImplementation(async (...args) => {
      const stored = await original(...args);
      await deps.writes.deleteAsset({ asset });
      return stored;
    });
    await handleThumbnailQueue([msg], deps);
    expect(deps.storage.put).toHaveBeenCalledTimes(2);
    expect(await keys(deps, `assets/${asset.id}/_thumbs/`)).toEqual([]);
    expect(await deps.metadata.find(asset.id)).toBeNull();
  });

  test.each([
    [new Error("connection lost"), "retry"],
    [new PermanentThumbnailFailure("undecodable"), "ack"],
  ])(
    "the container wrote some sizes, the version was deleted, and then it failed: %s", async (failure, outcome) => {
      const base = world(WITH_CONTAINER).deps;
      const { asset } = await firstUpload(base, png(10, 10));
      const { version } = await nextVersion(base, asset.id, GIF);
      const key = `assets/${asset.id}/v/${version.id}/_thumbs/xs.webp`;
      const msg = message({ assetId: asset.id, versionId: version.id, sourceKey: `assets/${asset.id}/v/${version.id}/a.png`, contentType: "image/png", size: GIF.length });
      await handleThumbnailQueue([msg], withContainer(base, async () => {
        await put(base, key, GIF);
        await base.versions.delete(version.id);
        throw failure;
      }));
      expect(msg.outcome).toBe(outcome);
      expect(await keys(base, `assets/${asset.id}/v/${version.id}/_thumbs/`)).toEqual([]);
      if (outcome === "ack") return;

      await put(base, key, GIF); // a write that was still on its way when the call failed
      const again = message(msg.body);
      await handleThumbnailQueue([again], base);
      expect(again.outcome).toBe("ack");
      expect(await keys(base, `assets/${asset.id}/v/${version.id}/_thumbs/`)).toEqual([]);
    });
});

/** A presigned upload whose bytes are stored and whose declared hash is not confirmed yet. */
async function unverifiedUpload(deps: Deps, bytes: Bytes, declared: string, sessionId = SESSION) {
  const asset: AssetMetadata = {
    id: "pending", filename: "a.png", contentType: "image/png", size: bytes.length, createdAt: Date.now(), expiresAt: 0,
    sessionId, sha256: declared, integrity: "pending",
  };
  const key = `assets/${asset.id}/a.png`;
  await put(deps, key, bytes);
  asset.storeEtag = (await deps.storage.head(key))!.etag;
  const job = newVerificationJob(asset, Date.now());
  await deps.writes.createAsset({ asset, verificationJob: job });
  return {
    key, job, asset, msg: message({ assetId: asset.id, sourceKey: key, contentType: "image/png", size: bytes.length }),
    verify: () => applyVerificationResult(deps, job, { status: "completed", sha256: sha256(bytes) }),
  };
}

test("a source that moved to a blob while the message waited is read from the blob", async () => {
  const { deps } = world();
  const bytes = png(200, 200);
  const sessionId = "ab12";
  await uploadAsset(deps.writes, deps.storage, { ...file(bytes), sha256: sha256(bytes) }, 3600, deps.baseUrl, {
    sessionId, access: "unset", blob: { refs: deps.blobRefs, scope: blobScope(null, sessionId)! },
  });
  const { key, msg, verify, asset } = await unverifiedUpload(deps, bytes, sha256(bytes), sessionId);
  expect(await verify()).toBe("verified");
  expect((await deps.metadata.find(asset.id))!.blobKey).toMatch(/^blobs\//);
  await deps.storage.delete(key);

  await handleThumbnailQueue([msg], deps);
  const row = (await deps.metadata.find(asset.id))!;
  expect(row.thumbnails!.sizes).toEqual(["xs", "sm"]);

  const generate = vi.fn(async () => ({ sizes: ["xs" as const] }));
  const containerOnly = { ...deps, thumbnails: { ...deps.thumbnails, generators: { inline: null, container: true } } };
  await handleThumbnailQueue([message(msg.body)], withContainer(containerOnly, generate));
  expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceKey: row.blobKey }));
});

describe("an upload whose hash turns out wrong keeps no thumbnails", () => {
  test.each(["before", "during", "after"])("rejected %s the generation", async (when) => {
    const { deps } = world();
    const { asset, msg, verify } = await unverifiedUpload(deps, png(200, 200), "0".repeat(64));
    if (when === "before") await verify();
    if (when === "during") {
      const original = deps.storage.put.bind(deps.storage);
      vi.spyOn(deps.storage, "put").mockImplementation(async (...args) => {
        const stored = await original(...args);
        await verify();
        await original(args[0], new Blob([GIF]).stream(), "image/webp", GIF.length); // the row is gone, and one more thumbnail lands
        return stored;
      });
    }
    await handleThumbnailQueue([msg], deps);
    if (when === "after") {
      expect(await keys(deps, `assets/${asset.id}/_thumbs/`)).toHaveLength(2);
      expect(await verify()).toBe("rejected");
    }
    expect(msg.outcome).toBe("ack");
    expect(await deps.metadata.find(asset.id)).toBeNull();
    expect(await keys(deps, `assets/${asset.id}/`)).toEqual([]);
  });
});

describe("the original upload as version 0", () => {
  const originals = async () => {
    const { deps } = world(INLINE_ONLY, { ORIGINAL_VERSIONS: "on" });
    const { asset, msg } = await firstUpload(deps, png(200, 100));
    const original = (await deps.versions.findLatest(asset.id))!;
    expect(original.version).toBe(0);
    await nextVersion(deps, asset.id, png(20, 20));
    const deleteOriginal = () => deps.writes.deleteVersion({ version: original, usageScopes: ["anonymous"], cleanupPrefixes: [] });
    return { deps, asset, msg, original, deleteOriginal, prefix: `assets/${asset.id}/_thumbs/` };
  };

  test("shows the marker of the asset's row", async () => {
    const { deps, msg, original } = await originals();
    await handleThumbnailQueue([msg], deps);
    expect((await deps.versions.find(original.id))!.thumbnails?.sizes).toEqual(["xs", "sm"]);
  });

  test("gets no thumbnails once it is deleted, though its asset stays", async () => {
    const { deps, asset, msg, deleteOriginal, prefix } = await originals();
    await deleteOriginal();
    await handleThumbnailQueue([msg], deps);
    expect(msg.outcome).toBe("ack");
    expect(await keys(deps, prefix)).toEqual([]);
    expect((await deps.metadata.find(asset.id))!.thumbnails).toBeUndefined();
  });

  test.each(["succeeds", "fails"])("deleted during a run that %s, it leaves none", async (end) => {
    const { deps, asset, msg, deleteOriginal, prefix } = await originals();
    const slow = withContainer({ ...deps, thumbnails: { ...deps.thumbnails, generators: { inline: null, container: true } } }, async () => {
      await put(deps, `${prefix}xs.webp`, png(1, 1), "image/webp");
      await deleteOriginal();
      if (end === "fails") throw new Error("the store went away");
      return { sizes: ["xs"] };
    });
    await handleThumbnailQueue([msg], slow);
    expect(await keys(deps, prefix)).toEqual([]);
    expect((await deps.metadata.find(asset.id))!.thumbnails).toBeUndefined();
  });
});
