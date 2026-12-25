import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { parseInterval, tick } from "./scheduler";

const SECRET = "scheduler-test-secret";
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function serverThat(answers: RequestListener): Promise<string> {
  const server = createServer(answers);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("asks for a tick at the address containers use, with the secret", async () => {
  const seen: (string | undefined)[] = [];
  const url = await serverThat((request, response) => {
    seen.push(request.method, request.url, request.headers.authorization);
    response.end('{"extraction":0}');
  });
  expect(await tick({ BASE_URL: "http://unused.invalid", CONTAINER_CALLBACK_URL: url, INTERNAL_API_SECRET: SECRET })).toBe('{"extraction":0}');
  expect(seen).toEqual(["POST", "/internal/cron", `Bearer ${SECRET}`]);
});

test("does not follow a redirect with the secret", async () => {
  let followed = false;
  const other = await serverThat((_, response) => {
    followed = true;
    response.end();
  });
  const url = await serverThat((_, response) => response.writeHead(307, { Location: other }).end());
  await expect(tick({ BASE_URL: url, INTERNAL_API_SECRET: SECRET })).rejects.toThrow("the server answered 307");
  expect(followed).toBe(false);
});

test("says why a tick failed, without the secret", async () => {
  const silent = await serverThat(() => {});
  await expect(tick({ BASE_URL: silent, INTERNAL_API_SECRET: SECRET }, 50)).rejects.toThrow("the server did not answer (TimeoutError)");
  await expect(tick({ BASE_URL: "http://127.0.0.1:1", INTERNAL_API_SECRET: SECRET })).rejects.toThrow(/^the server did not answer/);
  await expect(tick({ BASE_URL: silent })).rejects.toThrow("INTERNAL_API_SECRET is not set");
  await expect(tick({ INTERNAL_API_SECRET: SECRET })).rejects.toThrow(/BASE_URL/);
});

test("reads the interval", () => {
  expect(parseInterval([])).toBeNull();
  expect(parseInterval(["--every", "60"])).toBe(60);
  for (const args of [["--every"], ["--every", "0"], ["--every", "1.5"], ["60"], ["--every", "60", "x"]]) {
    expect(() => parseInterval(args)).toThrow(/usage/);
  }
});
