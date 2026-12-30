import { afterAll, afterEach } from "vitest";
import { answerChecker } from "./answers";
import { BASE, observeRawGet } from "./helpers";

const endpoint = new URL(BASE);
const request = globalThis.fetch;
let checker: Promise<ReturnType<typeof answerChecker>> | undefined;
const pending: Promise<string | undefined>[] = [];

async function load() {
  const res = await request(new URL("/api/v1/doc", endpoint));
  if (!res.ok) throw new Error(`status ${res.status}`);
  return answerChecker(await res.json() as Parameters<typeof answerChecker>[0]);
}

async function observe(url: URL, host: string | null, method: string, status: number, type: string | null, copy: () => Response, signal?: AbortSignal | null) {
  if (url.origin !== endpoint.origin || (host && host !== endpoint.host)) return;
  if (!/^\/api\/v1(?:\/|$)/.test(url.pathname) && !url.pathname.startsWith("/files/")) return;
  const check = await (checker ??= load()).catch((error: Error) => async () => `GET /api/v1/doc: ${error.message}`);
  pending.push(check(method, url.pathname, status, type, copy).catch(() =>
    signal?.aborted ? undefined : `${method} ${url.pathname} ${status}: could not check the response body`));
}

globalThis.fetch = async (input, init) => {
  const res = await request(input, init);
  const req = input instanceof Request ? input : undefined;
  const headers = new Headers(init?.headers ?? req?.headers);
  const asked = new URL(req?.url ?? String(input));
  if (res.redirected && asked.origin === endpoint.origin && asked.pathname.startsWith("/api/v1/")) {
    pending.push(Promise.resolve(`${asked.pathname}: a redirect that fetch followed cannot be compared, ask with redirect: "manual"`));
  }
  await observe(new URL(res.url), headers.get("Host"), (init?.method ?? req?.method ?? "GET").toUpperCase(),
    res.status, res.headers.get("Content-Type"), () => res.clone(), init?.signal ?? req?.signal);
  return res;
};

observeRawGet((url, headers, res) =>
  observe(new URL(url), new Headers(headers).get("Host"), "GET", res.status, res.headers["content-type"] ?? null,
    () => new Response(res.body as BodyInit)));

// A test can catch a request error or retry it. Report contract violations independently.
async function verify() {
  const issues = new Set((await Promise.all(pending.splice(0))).filter(Boolean));
  if (issues.size) throw new Error([...issues].join("\n"));
}
afterEach(verify);
afterAll(async () => {
  globalThis.fetch = request;
  observeRawGet(undefined);
  await verify();
});
