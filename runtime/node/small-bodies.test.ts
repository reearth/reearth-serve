import { expect, test } from "vitest";
import { SmallBodies } from "./small-bodies";

const post = (body: BodyInit, headers = {}) => new Request("http://localhost/x", { method: "POST", body, headers, duplex: "half" } as RequestInit);
/** Sends `size` bytes and then nothing more. */
const unfinished = (size: number) => new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new Uint8Array(size)) });

test("a body arrives whole, or is refused when it is too large", async () => {
  const bodies = new SmallBodies({ maxBytes: 10 });
  const small = await bodies.read(post("0123456789"));
  expect("request" in small && (await small.request.text())).toBe("0123456789");
  expect(await bodies.read(post("0123456789a"))).toMatchObject({ code: "body_too_large" });
  expect(await bodies.read(post("x", { "Content-Length": "11" }))).toMatchObject({ code: "body_too_large" });
});

test("bodies that do not end hold little, and not for long", async () => {
  const bodies = new SmallBodies({ maxBytes: 10, maxArrivingBytes: 20, timeoutMs: 200 });
  const slow = [bodies.read(post(unfinished(9))), bodies.read(post(unfinished(9)))];
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await bodies.read(post("0123"))).toMatchObject({ code: "server_busy" });
  for (const refusal of await Promise.all(slow)) expect(refusal).toMatchObject({ code: "body_timeout" });
  expect(await bodies.read(post("0123456789"))).toHaveProperty("request");
});

test("an interrupted body has its own refusal", async () => {
  const body = new ReadableStream({ pull(controller) { controller.error(new Error("closed")); } });
  expect(await new SmallBodies().read(post(body))).toMatchObject({ code: "body_incomplete" });
});
