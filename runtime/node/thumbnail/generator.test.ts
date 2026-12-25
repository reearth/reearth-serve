import { expect, test } from "vitest";
import { ThumbnailThread } from "./generator";
import { imageHeader } from "../../../core/thumbnail/header";
import { PermanentThumbnailFailure } from "../../../core/thumbnail/port";
import { png } from "../thumbnail-fixture";

const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z";

const script = (source: string) => new URL(`data:text/javascript,${encodeURIComponent(source)}`);
const thread = new ThumbnailThread({ maxPixels: 16_000_000 });

const sizes = (thumbnails: { size: string; data: ArrayBuffer }[]) =>
  thumbnails.map(({ size, data }) => { const { width, height } = imageHeader(data)!; return [size, width, height]; });

test("makes every size below the size of a PNG, and reads its own WebP again", async () => {
  const thumbnails = await thread.generate(png(1000, 500).buffer, "png");
  expect(sizes(thumbnails)).toEqual([
    ["xs", 64, 32],
    ["sm", 128, 64],
    ["md", 512, 256],
  ]);
  expect(sizes(await thread.generate(thumbnails[2].data, "webp"))).toEqual([["xs", 64, 32], ["sm", 128, 64]]);
}, 60_000);

test("reads a JPEG", async () => {
  const source = new Uint8Array(Buffer.from(JPEG, "base64")).buffer;
  expect(sizes(await thread.generate(source, "jpeg"))).toEqual([["xs", 1, 1]]);
}, 60_000);

test("an image that is cut off, or needs more memory than a codec may have, fails alone and for good", async () => {
  const cut = png(300, 300).slice(0, 80).buffer;
  await expect(thread.generate(cut, "png")).rejects.toThrow(PermanentThumbnailFailure);
  const huge = png(20_000, 1, { width: 20_000, height: 20_000 }).buffer;
  await expect(thread.generate(huge, "png")).rejects.toThrow(PermanentThumbnailFailure);
  expect(await thread.generate(png(10, 10).buffer, "png")).toHaveLength(1);
}, 60_000);

test("a header that lies about the size does not get the image through", async () => {
  // What a decoder reads as 2000 x 1500, while the caller was told something small.
  await expect(new ThumbnailThread({ maxPixels: 10_000 }).generate(png(2000, 1500).buffer, "png")).rejects.toThrow("2000 x 1500");
}, 60_000);

test("a decoder that does not return is stopped, and this thread goes on meanwhile", async () => {
  const stuck = new ThumbnailThread({ entry: script("while (true) {}"), timeoutMs: 1000, maxPixels: 1 });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  const failure = await stuck.generate(new ArrayBuffer(1), "png").catch((e: unknown) => e);
  clearInterval(timer);
  expect(failure).toMatchObject({ message: "no thumbnails after 1 seconds" });
  expect(failure).not.toBeInstanceOf(PermanentThumbnailFailure);
  expect(ticks).toBeGreaterThan(10);
});

test("the thread does not see the settings of the server", async () => {
  process.env.THUMBNAIL_TEST_SETTING = "secret";
  const probe = new ThumbnailThread({
    entry: script('import { parentPort } from "node:worker_threads"; parentPort.postMessage({ failure: JSON.stringify(process.env) });'),
    maxPixels: 1,
  });
  await expect(probe.generate(new ArrayBuffer(1), "png")).rejects.toThrow(/^{}$/);
  delete process.env.THUMBNAIL_TEST_SETTING;
});
