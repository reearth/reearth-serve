import { describe, expect, test } from "vitest";
import { hash53, PathSet } from "./path-set";

describe("PathSet", () => {
  test("holds what it was given and nothing else", () => {
    const set = new PathSet();
    const paths = Array.from({ length: 200_000 }, (_, i) => `udx/bldg/${i % 97}/${i}.gml`);
    for (const path of paths) set.add(path);
    for (const path of paths.slice(0, 100)) set.add(path);
    expect(paths.filter((path) => !set.has(path))).toEqual([]);
    expect(paths.filter((path) => set.has(`${path}x`) || set.has(`x/${path}`))).toEqual([]);
  });

  test("tells close paths apart", () => {
    const set = new PathSet();
    for (const path of ["", "a", "ab", "日本語/あ.txt"]) set.add(path);
    for (const path of ["b", "ba", "a/", "日本語/い.txt", "A"]) expect(set.has(path), path).toBe(false);
  });

  test("gives the same path another slot under another key", () => {
    const paths = Array.from({ length: 1000 }, (_, i) => `${i}`);
    const [a, b] = [new Uint32Array([1, 2]), new Uint32Array([1, 3])];
    expect(paths.filter((p) => hash53(p, a) === hash53(p, b))).toEqual([]);
    const slots = 1 << 11;
    const shared = paths.filter((p) => hash53(p, a) % slots === 7);
    const spread = new Set(paths.map((p) => hash53(p, b) % slots));
    expect(shared.length).toBeLessThan(10);
    expect(spread.size).toBeGreaterThan(600);
  });

  test("stays inside 53 bits and uses all of them", () => {
    const key = new Uint32Array([0xffffffff, 0x80000000]);
    const hashes = Array.from({ length: 5000 }, (_, i) => hash53(`p${i}`, key));
    expect(hashes.every((h) => Number.isSafeInteger(h) && h >= 0)).toBe(true);
    for (let bit = 0; bit < 53; bit++) {
      const set = hashes.filter((h) => Math.floor(h / 2 ** bit) % 2 === 1).length;
      expect(set, `bit ${bit}`).toBeGreaterThan(2200);
      expect(set, `bit ${bit}`).toBeLessThan(2800);
    }
  });
});
