import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { callForJson, renewed } from "./cloud-api";

let server: Server | undefined;
afterEach(() => server?.close());

async function serving(listener: RequestListener): Promise<string> {
  server = createServer(listener);
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("a refusal is told by its code, without the text of the answer", async () => {
  const url = await serving((_, res) => res.writeHead(403).end('{"code":"AccessDenied","message":"env GRANT=secret is not allowed"}'));
  const call = callForJson("test:Call", new Request(url), (body) => (body as { code: string }).code);
  await expect(call).rejects.toMatchObject({ message: "test:Call failed (403 AccessDenied)", status: 403 });
});

test("an answer that is not JSON, a redirect and silence are failures", async () => {
  const page = await serving((req, res) => (req.url === "/moved" ? res.writeHead(302, { Location: "/" }).end() : res.end("<html>")));
  await expect(callForJson("test:Call", new Request(page), () => undefined)).rejects.toMatchObject({ status: 200 });
  await expect(callForJson("test:Call", new Request(`${page}/moved`), () => undefined)).rejects.toMatchObject({ status: null });
  await expect(callForJson("test:Call", new Request("http://127.0.0.1:1"), () => undefined)).rejects.toMatchObject({ status: null });
});

test("a value is renewed shortly before its end, once for all, and kept if that fails", async () => {
  const MINUTE = 60_000;
  let now = 0;
  let renewals = 0;
  let broken = false;
  const get = renewed(async () => {
    if (broken) throw new Error("no answer");
    return { value: ++renewals, expiresAt: now + 60 * MINUTE };
  }, () => now);

  expect(await Promise.all([get(), get()])).toEqual([1, 1]);
  now = 54 * MINUTE;
  expect(await get()).toBe(1);
  broken = true;
  now = 56 * MINUTE;
  expect(await get()).toBe(1);
  now = 60 * MINUTE;
  await expect(get()).rejects.toThrow("no answer");
  broken = false;
  expect(await get()).toBe(2);
});
