import { expect, test } from "vitest";
import { ThumbnailThread } from "./generator";
import { png } from "./test-images";

const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z";

const script = (source: string) => new URL(`data:text/javascript,${encodeURIComponent(source)}`);
const MAX_PIXELS = 16_000_000;
const thread = new ThumbnailThread();

test("makes every size below the size of a PNG, and reads its own WebP again", async () => {
  const result = await thread.generate({ source: png(1000, 500).buffer, contentType: "image/png", maxPixels: MAX_PIXELS });
  if ("failure" in result) throw new Error(result.failure);
  expect(result.thumbnails.map(({ size, width, height }) => [size, width, height])).toEqual([
    ["xs", 64, 32],
    ["sm", 128, 64],
    ["md", 512, 256],
  ]);

  const again = await thread.generate({ source: result.thumbnails[2].data, contentType: "image/webp", maxPixels: MAX_PIXELS });
  expect(again).toMatchObject({ thumbnails: [{ size: "xs", width: 64, height: 32 }, { size: "sm", width: 128, height: 64 }] });
}, 60_000);

test("reads a JPEG", async () => {
  const source = new Uint8Array(Buffer.from(JPEG, "base64")).buffer;
  expect(await thread.generate({ source, contentType: "image/jpeg", maxPixels: MAX_PIXELS })).toMatchObject({ thumbnails: [{ size: "xs", width: 1, height: 1 }] });
}, 60_000);

test("an image that is cut off, or needs more memory than a codec may have, fails alone", async () => {
  const cut = png(300, 300).slice(0, 80).buffer;
  expect(await thread.generate({ source: cut, contentType: "image/png", maxPixels: MAX_PIXELS })).toHaveProperty("failure");
  const huge = png(20_000, 20_000, 1).buffer;
  expect(await thread.generate({ source: huge, contentType: "image/png", maxPixels: MAX_PIXELS })).toHaveProperty("failure");
  expect(await thread.generate({ source: png(10, 10).buffer, contentType: "image/png", maxPixels: MAX_PIXELS })).toHaveProperty("thumbnails");
}, 60_000);

test("a header that lies about the size does not get the image through", async () => {
  // What a decoder reads as 2000 x 1500, while the caller was told something small.
  expect(await thread.generate({ source: png(2000, 1500).buffer, contentType: "image/png", maxPixels: 10_000 }))
    .toEqual({ failure: expect.stringContaining("2000 x 1500") });
}, 60_000);

test("a decoder that does not return is stopped, and this thread goes on meanwhile", async () => {
  const stuck = new ThumbnailThread({ entry: script("while (true) {}"), timeoutMs: 1000 });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  await expect(stuck.generate({ source: new ArrayBuffer(1), contentType: "image/png", maxPixels: MAX_PIXELS })).rejects.toThrow("no thumbnails after 1 seconds");
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(10);
});

test("the thread does not see the settings of the server", async () => {
  process.env.THUMBNAIL_TEST_SETTING = "secret";
  const probe = new ThumbnailThread({
    entry: script('import { parentPort } from "node:worker_threads"; parentPort.postMessage({ failure: JSON.stringify(process.env) });'),
  });
  expect(await probe.generate({ source: new ArrayBuffer(1), contentType: "image/png", maxPixels: MAX_PIXELS })).toEqual({ failure: "{}" });
  delete process.env.THUMBNAIL_TEST_SETTING;
});
