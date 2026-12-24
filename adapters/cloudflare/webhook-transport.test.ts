import { afterEach, expect, test, vi } from "vitest";
import { parseWebhookUrl } from "../../core/webhook/target";
import { MAX_RESPONSE_BYTES, type AddressResolver } from "../../core/webhook/transport";
import { CloudflareWebhookTransport } from "./webhook-transport";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const target = parseWebhookUrl("https://hooks.example.com/hook?token=1")!;
const REQUEST = { headers: { "webhook-id": "whd_1" }, body: "{}" };
const resolvesTo = (...addresses: string[]): AddressResolver => ({ resolve: async () => addresses });
const PUBLIC = resolvesTo("8.8.8.8", "2606:4700::1111");
const transport = (resolver = PUBLIC, allowed: string[] = []) => new CloudflareWebhookTransport(resolver, new Set(allowed));

function stubFetch(answer: (init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer(init);
  });
  return calls;
}

test("posts once, without following redirects", async () => {
  const calls = stubFetch(() => new Response("moved", { status: 302, headers: { location: "https://10.0.0.1/", "retry-after": "5" } }));
  expect(await transport().send(target, REQUEST)).toEqual({ status: 302, retryAfter: "5" });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    url: target.url,
    init: { method: "POST", redirect: "manual", body: "{}", headers: { "webhook-id": "whd_1", "content-type": "application/json", "user-agent": "Serve-Webhooks/1" } },
  });
});

test("an address that is not public, or none, sends nothing", async () => {
  const calls = stubFetch(() => new Response());
  expect(await transport(resolvesTo("8.8.8.8", "::ffff:10.0.0.1")).send(target, REQUEST)).toEqual({ error: "refused_address" });
  expect(await transport(resolvesTo()).send(target, REQUEST)).toEqual({ error: "refused_address" });
  expect(await transport(resolvesTo("10.0.0.1")).checkAddress(target)).toBe("refused_address");
  expect(await transport().checkAddress(target)).toBeNull();
  expect(calls).toHaveLength(0);
  expect(await transport(resolvesTo("10.0.0.1"), ["hooks.example.com"]).send(target, REQUEST)).toEqual({ status: 200, retryAfter: null });
});

test("reads a small part of a huge body and cancels the rest", async () => {
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 4096;
      controller.enqueue(new Uint8Array(4096));
    },
    cancel() { cancelled = true; },
  });
  stubFetch(() => new Response(body));
  expect(await transport().send(target, REQUEST)).toEqual({ status: 200, retryAfter: null });
  expect(cancelled).toBe(true);
  expect(sent).toBeLessThanOrEqual(MAX_RESPONSE_BYTES + 2 * 4096);
});

test("the error of the platform is not passed on, and the time limit covers the body", async () => {
  stubFetch(() => { throw new Error("connect to 10.0.0.1 refused"); });
  expect(await transport().send(target, REQUEST)).toEqual({ error: "connection" });

  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    return controller.signal;
  });
  stubFetch(({ signal }) => new Response(new ReadableStream({
    start(controller) { signal!.addEventListener("abort", () => controller.error(new Error("aborted"))); },
  })));
  expect(await transport().send(target, REQUEST)).toEqual({ error: "timeout" });
});
