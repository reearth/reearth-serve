import { expect, test } from "vitest";
import { withMemoryLimit } from "./wasm-module";

const HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
/** Exports its only memory as "m". */
const EXPORT = [7, 5, 1, 1, 0x6d, 2, 0];

function memoryOf(wasm: Uint8Array<ArrayBuffer>): WebAssembly.Memory {
  return new WebAssembly.Instance(new WebAssembly.Module(wasm)).exports.m as WebAssembly.Memory;
}

test.each([
  ["no limit", [5, 3, 1, 0, 1]],
  ["a higher limit", [5, 5, 1, 1, 1, 0x80, 0x10]],
])("a module with %s cannot grow past the given one", (_, section) => {
  const memory = memoryOf(withMemoryLimit(Uint8Array.from([...HEADER, ...section, ...EXPORT]), 200));
  memory.grow(199);
  expect(() => memory.grow(1)).toThrow(RangeError);
});

test("a lower limit stays", () => {
  const memory = memoryOf(withMemoryLimit(Uint8Array.from([...HEADER, 5, 4, 1, 1, 1, 2, ...EXPORT]), 200));
  memory.grow(1);
  expect(() => memory.grow(1)).toThrow(RangeError);
});

test("a module whose memory comes from elsewhere is refused", () => {
  expect(() => withMemoryLimit(Uint8Array.from(HEADER), 200)).toThrow(/does not declare its memory/);
});
