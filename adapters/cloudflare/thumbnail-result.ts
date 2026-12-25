import { PermanentThumbnailFailure } from "../../core/thumbnail/port";
import { isThumbnailSize, type ThumbnailSize } from "../../core/thumbnail/sizes";

/** The container's answer to `/generate`; see `container/thumbnail/main.go`. */
export async function readThumbnailResult(res: Response): Promise<{ sizes: ThumbnailSize[] }> {
  const text = await res.text().catch(() => "");
  const body = parseObject(text);
  if (res.ok && Array.isArray(body.sizes)) {
    return { sizes: body.sizes.filter((size): size is ThumbnailSize => typeof size === "string" && isThumbnailSize(size)) };
  }
  // Both, so an error page from whatever sits in front of the container is retried.
  if (res.status === 422 && body.permanent === true) throw new PermanentThumbnailFailure(String(body.error));
  // The request held signed URLs, so only the reason the container chose to give is repeated.
  throw new Error(`container returned ${res.status}${typeof body.error === "string" ? `: ${body.error}` : ""}`);
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const read = (status: number, body: string) => readThumbnailResult(new Response(body, { status }));

  test("returns the sizes the container wrote", async () => {
    expect(await read(200, '{"ok":true,"sizes":["xs","sm"]}')).toEqual({ sizes: ["xs", "sm"] });
  });

  test("a marked 422 is permanent, with the container's reason", async () => {
    await expect(read(422, '{"permanent":true,"error":"not an image"}')).rejects.toThrow(PermanentThumbnailFailure);
    await expect(read(422, '{"permanent":true,"error":"not an image"}')).rejects.toThrow("not an image");
  });

  test("a size it does not know is left out", async () => {
    expect(await read(200, '{"sizes":["xs","huge",3]}')).toEqual({ sizes: ["xs"] });
  });

  test.each([[500, '{"error":"put failed"}'], [500, '{"permanent":true,"error":"x"}'], [500, '{"sizes":["xs"]}'], [422, "<html>"], [200, '{"ok":true}'], [503, "null"]])(
    "%i %s is retried", async (status, body) => {
      await expect(read(status, body)).rejects.not.toBeInstanceOf(PermanentThumbnailFailure);
    });

  test("an answer that is not the container's own is not repeated", async () => {
    await expect(read(502, "upstream: https://store/bkt/key?X-Amz-Signature=abc")).rejects.toThrow(/^container returned 502$/);
  });
}
