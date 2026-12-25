import { expect, test, vi } from "vitest";
import { createPageCache } from "./page-cache";

type Page = { n: number };
const pagesOf = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, i) => ({ n: first + i })) as [Page, ...Page[]];

test("pages read together are held for later callers, up to the limit", async () => {
  const load = vi.fn(async (first: number, last: number) => pagesOf(first, last));
  const page = createPageCache<Page>({ load, bytesOf: () => 1, maxBytes: 3 });
  expect(await page(0, 3)).toEqual(pagesOf(0, 3));
  expect(await page(3)).toEqual([{ n: 3 }]);
  expect(load).toHaveBeenCalledTimes(1);
  await page(0);
  expect(load).toHaveBeenLastCalledWith(0, 0);
});

test("who wants one page neither waits for a read of many from there nor fails with it", async () => {
  let fail = (_: Error) => {};
  const page = createPageCache<Page>({
    load: (first, last) => (last > first ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve(pagesOf(first, last))),
    bytesOf: () => 1,
    maxBytes: 4,
  });
  const many = page(0, 3);
  expect(await page(0)).toEqual([{ n: 0 }]);
  fail(new Error("storage"));
  await expect(many).rejects.toThrow("storage");
});
