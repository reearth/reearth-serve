import { expect, test } from "vitest";
import { ObjectBytes } from "./object-bytes";
import { pacedStorage } from "./testing/harness";

const MIB = 1024 * 1024;
const bytes = Uint8Array.from({ length: 3 * MIB }, (_, i) => (i * 31 + (i >> 12)) & 0xff);

async function opened(end = bytes.byteLength) {
  const { storage, reads, put } = pacedStorage();
  await put("k", bytes);
  const etag = (await storage.head("k"))!.etag;
  const read = await ObjectBytes.open({ storage, key: "k", size: bytes.byteLength, etag }, 0, end);
  if (!read.ok) throw new Error(read.reason);
  return { object: read.bytes, reads, put };
}

test("a gap of up to 1 MiB is read past, and a longer one asked for afresh", async () => {
  const { object, reads } = await opened();
  await object.seek(MIB);
  expect((await object.next(1))![0]).toBe(bytes[MIB]);
  expect(reads).toHaveLength(1);
  await object.seek(MIB + 1 + MIB + 1);
  expect((await object.next(1))![0]).toBe(bytes[2 * MIB + 2]);
  expect(reads).toHaveLength(2);
  expect(reads[0].canceled).toBe(true);
});

test("goes back by one byte and no more, and not past its end", async () => {
  const { object } = await opened(100);
  await object.next(10);
  await object.seek(9);
  expect([...(await object.next(10))!]).toEqual([bytes[9]]);
  expect((await object.next(10))![0]).toBe(bytes[10]);
  await expect(object.seek(18)).rejects.toThrow("no way");
  await expect(object.seek(101)).rejects.toThrow("no way");
});

test("an object replaced before the second request is not mixed with the first", async () => {
  const { object, put } = await opened();
  await object.next(10);
  await put("k", bytes.slice().fill(1, 0, 1));
  await expect(object.seek(2 * MIB)).rejects.toThrow("changed");
});

test("a pending read ends when it is canceled", async () => {
  const { object, reads } = await opened();
  const next = object.next(10);
  object.cancel();
  await expect(next).rejects.toThrow("canceled");
  expect(reads[0].canceled).toBe(true);
});
