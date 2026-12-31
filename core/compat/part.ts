import type { StoredFile } from "../asset/model";
import { isRefused, type Refused } from "../file/locate";
import { sliceStream, withLength } from "../file/stream";
import { decompressStream } from "../asset/compression";
import { currentTimes } from "../request-log/times";
import type { OpenObject } from "./layer";
import type { ObjectInfo } from "./model";

export type Part = { offset: number; length: number };

const NO_RANGE: Refused = { refused: 501, error: "A range of this object cannot be read" };

/**
 * The object's own bytes, or one range within them, as its info describes
 * them. A stored object is read again at the range; an archive entry has no
 * such read and takes the range as it is opened. A deflated entry is opened
 * wrapped as gzip, which its info does not say, so it is decoded here. Null
 * when storage holds none.
 */
export function openBytes(
  object: Pick<OpenObject, "locate"> & { info: Pick<ObjectInfo, "contentEncoding"> }, part: Part | null,
): Promise<StoredFile | Refused | null>;
/** With `maxSkipped`, "too_far" when more than that would be decoded only to reach `part`. */
export function openBytes(
  object: Pick<OpenObject, "locate"> & { info: Pick<ObjectInfo, "contentEncoding"> }, part: Part | null, maxSkipped: number,
): Promise<StoredFile | Refused | "too_far" | null>;
export async function openBytes(
  { info, locate }: Pick<OpenObject, "locate"> & { info: Pick<ObjectInfo, "contentEncoding"> }, part: Part | null, maxSkipped = Infinity,
): Promise<StoredFile | Refused | "too_far" | null> {
  const located = await locate({
    range: part && { kind: "from", first: part.offset, last: part.offset + part.length - 1 }, ifRange: undefined,
  });
  if (!located || isRefused(located)) return located;
  currentTimes()?.isAbout({ file: located.from });
  const { file, rangeRead, contentEncoding, originalSize } = located;
  if (contentEncoding === "gzip" && info.contentEncoding !== "gzip") {
    if (!part || part.offset <= maxSkipped) return decoded(file, originalSize, part);
    await file.body.cancel().catch(() => undefined);
    return "too_far";
  }
  if (!part || (file.range?.offset === part.offset && file.range.length === part.length)) return file;
  await file.body.cancel().catch(() => undefined);
  if (!rangeRead) return NO_RANGE;
  const read = await rangeRead(part);
  if (!read || read.range?.length === part.length) return read;
  await read.body.cancel().catch(() => undefined);
  throw new Error("The stored object is shorter than its record says");
}

async function decoded(file: StoredFile, size: number | "unknown", part: Part | null): Promise<StoredFile | Refused> {
  if (size === "unknown") {
    await file.body.cancel().catch(() => undefined);
    return { refused: 501, error: "The size of this object is not known" };
  }
  const { contentEncoding: _, ...plain } = file;
  const body = decompressStream(file.body);
  if (!part) return { ...plain, size, body: withLength(body, size) };
  return {
    ...plain, size, range: { ...part, totalSize: size },
    body: withLength(sliceStream(body, part.offset, part.length, size), part.length),
  };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const { readStoredType } = await import("../file/media-type");
  type Range = Parameters<OpenObject["locate"]>[0]["range"];
  const TEXT = "0123456789";
  const info = { contentEncoding: null };
  const located = (text: string, range?: StoredFile["range"]) => ({
    from: "file" as const,
    file: { body: new Blob([text]).stream(), size: TEXT.length, contentType: "text/plain", ...(range && { range }) },
    mediaType: readStoredType("text/plain"), displayName: "e.txt", originalSize: "unknown" as const,
  });
  const textOf = async (found: StoredFile | Refused | null) => (found && "body" in found ? new Response(found.body).text() : found);

  test("an entry without a second read gets the range as it is opened", async () => {
    const asked: Range[] = [];
    const entry = { info, locate: async ({ range }: { range: Range }) => {
      asked.push(range);
      return located("345", { offset: 3, length: 3, totalSize: 10 });
    } };
    expect(await textOf(await openBytes(entry, { offset: 3, length: 3 }))).toBe("345");
    expect(asked).toEqual([{ kind: "from", first: 3, last: 5 }]);
  });

  test("a part that lies further into a deflated entry than the caller lets it skip is not decoded", async () => {
    let cancelled = false;
    const entry = { info, locate: async () => {
      const found = located("");
      found.file.body = new ReadableStream({ cancel: () => { cancelled = true; } });
      return { ...found, contentEncoding: "gzip", originalSize: 10 };
    } };
    expect(await openBytes(entry, { offset: 4, length: 3 }, 3)).toBe("too_far");
    expect(cancelled).toBe(true);
    expect(await openBytes(entry, { offset: 3, length: 3 }, 3)).toMatchObject({ range: { offset: 3 } });
  });

  test("a stored object is read again at the range, and one that can do neither is refused rather than sent whole", async () => {
    const stored = { info, locate: async () => ({
      ...located(TEXT), rangeRead: async ({ offset, length }: Part) => {
        const text = TEXT.slice(offset, offset + length);
        return { ...located(text).file, range: { offset, length: text.length, totalSize: TEXT.length } };
      },
    }) };
    expect(await textOf(await openBytes(stored, { offset: 3, length: 3 }))).toBe("345");
    await expect(openBytes(stored, { offset: TEXT.length - 1, length: 3 })).rejects.toThrow("shorter than its record");
    expect(await openBytes({ info, locate: async () => located(TEXT) }, { offset: 3, length: 3 })).toEqual(NO_RANGE);
    expect(await openBytes({ info, locate: async () => null }, { offset: 3, length: 3 })).toBeNull();
  });
}
