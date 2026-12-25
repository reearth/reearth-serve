import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../memory/storage";
import { hashSmallObject } from "./small-object";

const put = async (storage: MemoryFileStorage, body: string, contentEncoding?: string) => {
  await storage.put("k", new Blob([body]).stream(), "text/plain", body.length, contentEncoding ? { contentEncoding } : undefined);
  return createHash("sha256").update(body).digest("hex");
};

test("an object up to the limit is hashed as it is stored", async () => {
  const storage = new MemoryFileStorage();
  expect(await hashSmallObject(storage, "k", 4)).toBeNull();
  const sha256 = await put(storage, "four", "gzip");
  expect(await hashSmallObject(storage, "k", 4)).toBe(sha256);
});

test("a larger one is not read", async () => {
  const storage = new MemoryFileStorage();
  await put(storage, "fives");
  const get = vi.spyOn(storage, "get");
  expect(await hashSmallObject(storage, "k", 4)).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

test("one that is replaced by a larger one before the read is left to the container", async () => {
  const storage = new MemoryFileStorage();
  await put(storage, "four");
  const head = await storage.head("k");
  await put(storage, "fives");
  vi.spyOn(storage, "head").mockResolvedValue(head);
  const digest = vi.spyOn(storage, "digest");
  expect(await hashSmallObject(storage, "k", 4)).toBeNull();
  expect(digest).not.toHaveBeenCalled();
});
