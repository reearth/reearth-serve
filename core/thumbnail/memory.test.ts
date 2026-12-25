// What the in-process codecs hold, with the real WASM modules (ADR-009 section 4).
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { generateThumbnails } from "./generator";
import { ISOLATE_INLINE_LIMITS, PermanentThumbnailFailure } from "./port";
import type { InlineFormat } from "./plan";
import { png } from "../../runtime/node/thumbnail-fixture";

const wasm = vi.hoisted(() => async (path: string) => {
  const { readFile } = await import("node:fs/promises");
  return { default: await WebAssembly.compile(await readFile(`node_modules/@jsquash/${path}`)) };
});
vi.mock("../../node_modules/@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm", () => wasm("jpeg/codec/dec/mozjpeg_dec.wasm"));
vi.mock("../../node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm", () => wasm("png/codec/pkg/squoosh_png_bg.wasm"));
vi.mock("../../node_modules/@jsquash/webp/codec/dec/webp_dec.wasm", () => wasm("webp/codec/dec/webp_dec.wasm"));
vi.mock("../../node_modules/@jsquash/webp/codec/enc/webp_enc.wasm", () => wasm("webp/codec/enc/webp_enc.wasm"));
vi.mock("../../node_modules/@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm", () => wasm("resize/lib/resize/pkg/squoosh_resize_bg.wasm"));

const MIB = 1024 * 1024;
const heaps: WeakRef<WebAssembly.Memory>[] = [];
let collect: () => void;

function keep(instance: WebAssembly.Instance) {
  for (const value of Object.values(instance.exports)) if (value instanceof WebAssembly.Memory) heaps.push(new WeakRef(value));
}

/** MiB of every codec heap that something still refers to. */
async function heldMiB(): Promise<number> {
  for (let i = 0; i < 5; i++) {
    await new Promise((done) => setTimeout(done, 0));
    collect();
  }
  return heaps.reduce((sum, heap) => sum + (heap.deref()?.buffer.byteLength ?? 0), 0) / MIB;
}

beforeAll(() => {
  setFlagsFromString("--expose_gc");
  collect = runInNewContext("gc") as () => void;
  const instantiate = WebAssembly.instantiate as (...args: unknown[]) => Promise<WebAssembly.Instance & { instance?: WebAssembly.Instance }>;
  WebAssembly.instantiate = (async (...args: unknown[]) => {
    const result = await instantiate(...args);
    keep(result.instance ?? result);
    return result;
  }) as typeof WebAssembly.instantiate;
  WebAssembly.Instance = new Proxy(WebAssembly.Instance, {
    construct(target, args) {
      const instance = Reflect.construct(target, args) as WebAssembly.Instance;
      keep(instance);
      return instance;
    },
  });
});

beforeEach(() => {
  vi.stubGlobal("ImageData", class {
    constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
  });
  return () => { vi.unstubAllGlobals(); };
});

test("an image at the pixel limit leaves room for the API in a 128 MiB isolate", async () => {
  const thumbs = await generateThumbnails(png(1400, Math.floor(ISOLATE_INLINE_LIMITS.maxPixels / 1400)).buffer, "png");
  expect(thumbs.map(({ size }) => size)).toEqual(["xs", "sm", "md", "lg"]);
  expect(await heldMiB()).toBeLessThan(80);
});

test("images that fail to decode do not add up", async () => {
  const broken = (start: Uint8Array): ArrayBuffer => {
    const bytes = new Uint8Array(ISOLATE_INLINE_LIMITS.maxBytes);
    bytes.set(start);
    return bytes.buffer;
  };
  const sources: Record<InlineFormat, ArrayBuffer> = {
    png: broken(png(1000, 1000).slice(0, 1000)),
    jpeg: broken(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 16, 0, 16, 3])),
    webp: broken(new Uint8Array(30)),
  };
  const before = await heldMiB();
  for (let round = 0; round < 4; round++) {
    for (const [format, source] of Object.entries(sources) as [InlineFormat, ArrayBuffer][]) {
      const failure = await generateThumbnails(source, format).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(PermanentThumbnailFailure);
      expect((failure as Error).message).not.toContain("[object");
    }
  }
  expect(await heldMiB()).toBeLessThan(before + 20);
});

test.each<InlineFormat>(["jpeg", "png", "webp"])("a %s decoder that does not start is tried again, and says nothing about the image", async (format) => {
  await generateThumbnails(png(20, 20).buffer, "png");
  const out = new RangeError("out of memory");
  const { instantiate, Instance } = WebAssembly;
  WebAssembly.instantiate = (async () => { throw out; }) as unknown as typeof WebAssembly.instantiate;
  WebAssembly.Instance = class { constructor() { throw out; } } as unknown as typeof WebAssembly.Instance;
  try {
    const failure = await generateThumbnails(png(20, 20).buffer, format).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PermanentThumbnailFailure);
  } finally {
    Object.assign(WebAssembly, { instantiate, Instance });
  }
});
