import { expect, test } from "vitest";
import { PermanentThumbnailFailure } from "../../core/thumbnail/port";
import { MemoryFileStorage } from "../memory/storage";
import { REFUSED_STATUS, thumbnailResult } from "./thumbnails";

const image = { assetId: "a1", sourceKey: "assets/a1/photo.png", contentType: "image/png" };

async function storageWith(...keys: string[]) {
  const storage = new MemoryFileStorage();
  for (const key of keys) await storage.put(key, new Blob(["webp"]).stream(), "image/webp", 4);
  return storage;
}

test("a run that ended well reports the sizes that are stored, smallest first", async () => {
  const storage = await storageWith("assets/a1/_thumbs/sm.webp", "assets/a1/_thumbs/xs.webp", "assets/a1/v/v1/_thumbs/lg.webp");
  expect(await thumbnailResult(storage, image, { status: 0, reason: "" })).toEqual({ sizes: ["xs", "sm"] });
  expect(await thumbnailResult(storage, { ...image, versionId: "v1" }, { status: 0, reason: "" })).toEqual({ sizes: ["lg"] });
});

test("a refusal is final, and any other failure is not", async () => {
  const storage = await storageWith("assets/a1/_thumbs/xs.webp");
  const result = (status: number) => thumbnailResult(storage, image, { status, reason: "not an image" });
  await expect(result(REFUSED_STATUS)).rejects.toThrow(new PermanentThumbnailFailure("not an image"));
  await expect(result(1)).rejects.toThrow(new Error("the thumbnail container ended with status 1: not an image"));
  await expect(result(137)).rejects.not.toBeInstanceOf(PermanentThumbnailFailure);
});

test("a run that says it ended well but wrote nothing is tried again", async () => {
  await expect(thumbnailResult(await storageWith(), image, { status: 0, reason: "" })).rejects.toThrow("wrote nothing");
});
