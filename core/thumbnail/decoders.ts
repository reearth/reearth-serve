// Workers (and wrangler dev) cannot fetch WASM through file:// URLs, which is
// what jSquash does by default. A direct .wasm import is bundled as a
// WebAssembly.Module. The packages do not export the files, hence the paths.
import mozjpegFactory from "../../node_modules/@jsquash/jpeg/codec/dec/mozjpeg_dec.js";
import jpegWasm from "../../node_modules/@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm";
// @ts-expect-error: the package's .wasm.d.ts describes the exports, not the module that the bundler gives.
import pngWasm from "../../node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm";
import { initEmscriptenModule } from "../../node_modules/@jsquash/webp/utils.js";
import webpFactory from "../../node_modules/@jsquash/webp/codec/dec/webp_dec.js";
import webpWasm from "../../node_modules/@jsquash/webp/codec/dec/webp_dec.wasm";
import type { InlineFormat } from "./plan";

/** Throws, or answers null, for a source it cannot decode. */
type Decode = (source: ArrayBuffer) => ImageData | null;

/**
 * Starts a decoder for one image. WASM memory never shrinks,
 * and a decoder that fails does not free what it held, so a kept instance would
 * hold the largest image and the sum of all failures until the isolate ends.
 */
export const DECODERS: Record<InlineFormat, () => Promise<Decode>> = {
  jpeg: async () => {
    const jpeg = await initEmscriptenModule(mozjpegFactory, asModule(jpegWasm));
    return (source) => jpeg.decode(source, false);
  },
  webp: async () => {
    const webp = await initEmscriptenModule(webpFactory, asModule(webpWasm));
    return (source) => webp.decode(source);
  },
  png: startPng,
};

const asModule = (wasm: unknown) => wasm as WebAssembly.Module;

interface PngExports {
  memory: WebAssembly.Memory;
  decode(ptr: number, length: number): number;
  __wbindgen_malloc(size: number, align: number): number;
  __wbindgen_free(ptr: number, size: number, align: number): void;
}

// jSquash's own glue for this module keeps one instance and cannot replace it.
// These are the imports that `decode` needs; the import names belong to the
// build in @jsquash/png, and another build fails to start.
async function startPng(): Promise<Decode> {
  let image: ImageData | null = null;
  const unused = () => { throw new Error("unexpected call from the PNG decoder"); };
  const { exports } = await WebAssembly.instantiate(asModule(pngWasm), {
    wbg: {
      __wbg_newwithownedu8clampedarrayandsh_91db5987993a08fb: (ptr: number, length: number, width: number, height: number) => {
        image = new ImageData(new Uint8ClampedArray(png.memory.buffer, ptr >>> 0, length).slice(), width >>> 0, height >>> 0);
        png.__wbindgen_free(ptr, length, 1);
        return 0;
      },
      __wbindgen_throw: (ptr: number, length: number) => {
        throw new Error(new TextDecoder().decode(new Uint8Array(png.memory.buffer, ptr >>> 0, length)));
      },
      __wbindgen_memory: unused,
      __wbg_buffer_a448f833075b71ba: unused,
      __wbg_newwithbyteoffsetandlength_099217381c451830: unused,
      __wbindgen_object_drop_ref: () => {},
    },
  });
  const png = exports as unknown as PngExports;
  return (source) => {
    const ptr = png.__wbindgen_malloc(source.byteLength, 1) >>> 0;
    new Uint8Array(png.memory.buffer).set(new Uint8Array(source), ptr);
    png.decode(ptr, source.byteLength);
    return image;
  };
}
