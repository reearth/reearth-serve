import { expect, test } from "vitest";
import { createPageCache } from "./page-cache";

test("pages read together stay until their turn, also one that was held before", async () => {
  const reads: number[][] = [];
  const page = createPageCache({
    load: async (first, last) => {
      const read = Array.from({ length: last - first + 1 }, (_, i) => first + i);
      reads.push(read);
      return read.map((n) => ({ n })) as [{ n: number }, ...{ n: number }[]];
    },
    bytesOf: () => 1,
    maxBytes: 4,
  });
  for (const p of [1, 10, 11]) await page(p);
  reads.length = 0;
  for (const p of [0, 1, 2]) expect(await page(p, 2)).toEqual({ n: p });
  expect(reads).toEqual([[0, 1, 2]]);
});
