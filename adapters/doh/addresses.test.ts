import { afterEach, expect, test, vi } from "vitest";
import { DohAddressResolver } from "./addresses";

afterEach(() => vi.unstubAllGlobals());

const signal = AbortSignal.timeout(5000);

function resolverAnswering(answers: Record<string, Response | object>): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    asked.push(url.href);
    const answer = answers[url.searchParams.get("type")!];
    return answer instanceof Response ? answer : Response.json(answer);
  });
  return asked;
}

test("asks for both families and keeps address records only", async () => {
  const asked = resolverAnswering({
    A: { Status: 0, Answer: [{ type: 5, data: "cdn.example.net." }, { type: 1, data: "8.8.8.8" }, { type: 1, data: "10.0.0.1" }] },
    AAAA: { Status: 0, Answer: [{ type: 28, data: "2606:4700::1111" }] },
  });
  expect(await new DohAddressResolver("https://dns.example.com/q").resolve("hooks.example.com", signal)).toEqual(["8.8.8.8", "10.0.0.1", "2606:4700::1111"]);
  expect(asked).toEqual(["https://dns.example.com/q?name=hooks.example.com&type=A", "https://dns.example.com/q?name=hooks.example.com&type=AAAA"]);
});

test("a name without records of one family is not a failure", async () => {
  resolverAnswering({ A: { Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] }, AAAA: { Status: 0 } });
  expect(await new DohAddressResolver().resolve("hooks.example.com", signal)).toEqual(["8.8.8.8"]);
});

test("a name that does not exist has no address, which is not a failure", async () => {
  resolverAnswering({ A: { Status: 3 }, AAAA: { Status: 3 } });
  expect(await new DohAddressResolver().resolve("hooks.example.com", signal)).toEqual([]);
});

const A = { Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] };
test.each<[string, Response | object]>([
  ["SERVFAIL", { Status: 2 }], ["no status", {}], ["an HTTP error", new Response("", { status: 502 })],
  ["a redirect", new Response("", { status: 302 })], ["not JSON", new Response("<html>")],
])("%s for one family fails the whole lookup", async (_what, AAAA) => {
  resolverAnswering({ A, AAAA });
  await expect(new DohAddressResolver().resolve("hooks.example.com", signal)).rejects.toThrow();
});
