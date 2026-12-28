import { HTTPException } from "hono/http-exception";
import { expect, test } from "vitest";
import { buildNodeRuntime } from "../runtime/node/deps";
import { createApp } from "./app";
import { problem } from "./errors";

function api() {
  return createApp(buildNodeRuntime({ BASE_URL: "http://localhost" }).deps);
}

test("a validator identifies the field without returning the request", async () => {
  const res = await api().request("/api/v1/assets/uploads", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename: "private.txt", size: -1 }),
  });
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await res.json()).toEqual({
    title: "Bad Request", status: 400, code: "invalid_request", detail: expect.any(String),
    errors: [{ field: "size", code: "too_small", detail: expect.any(String) }],
  });
});

test("a wrong method still goes through sign-in and HEAD has no body", async () => {
  const app = api();
  const path = "/api/v1/assets/absent/signed-urls";
  const refused = await app.request(path, { method: "PUT", headers: { "X-Session-Id": "invalid" } });
  expect(refused.status).toBe(401);
  expect(refused.headers.has("Allow")).toBe(false);
  expect(refused.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(refused.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
  expect(refused.headers.get("Content-Type")).toBe("application/problem+json");
  const head = await app.request(path, { method: "HEAD" });
  expect(head.status).toBe(405);
  expect(head.headers.get("Allow")?.split(", ").sort()).toEqual(["OPTIONS", "POST"]);
  expect(head.body).toBeNull();
});

test("a handler can keep its headers and give extra fields", async () => {
  const app = api();
  const verification = { type: "TXT", record: "example", value: "test" };
  const cname = { target: "site.example" };
  app.get("/api/v1/host", (c) => {
    c.header("X-Session-Id", "session");
    c.header("WWW-Authenticate", "Bearer");
    c.header("Content-Length", "10");
    return c.json({ error: "Verify", verification, cname }, 409);
  });
  const host = await app.request("/api/v1/host");
  expect(host.headers.get("X-Session-Id")).toBe("session");
  expect(host.headers.get("WWW-Authenticate")).toBe("Bearer");
  expect(host.headers.has("Content-Length")).toBe(false);
  expect(await host.json()).toEqual({ title: "Conflict", status: 409, code: expect.any(String), detail: "Verify", verification, cname });
});

test("an HTTP exception keeps its status and omits unexpected text", async () => {
  const app = api();
  app.get("/api/v1/exception", () => { throw new HTTPException(418, { message: "private" }); });
  const res = await app.request("/api/v1/exception");
  expect(res.status).toBe(418);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await res.text()).not.toContain("private");
});

test("a successful stream reaches the caller untouched", async () => {
  const app = api();
  const response = new Response(new ReadableStream({}, { highWaterMark: 0 }));
  app.get("/api/v1/stream", () => response);
  const res = await app.request("/api/v1/stream");
  expect(res).toBe(response);
  expect(res.bodyUsed).toBe(false);
  expect(res.body?.locked).toBe(false);
  await res.body?.cancel();
});

test("the file, internal, site and storage responses keep their formats", async () => {
  const app = createApp({
    ...buildNodeRuntime({ BASE_URL: "https://api.example.test" }).deps,
    siteHostSuffix: ".sites.example.org", compatApiHost: "gcs.example.test",
  });
  const get = (path: string, host = "api.example.test") => app.request("https://" + host + path, { headers: { Host: host } });
  expect(await (await get("/api/internal/jobs")).json()).toEqual({ error: "Internal API not configured" });
  expect(await (await get("/files/absent/a")).json()).toEqual({ error: "File not found" });
  expect(await (await get("/api/v1/missing", "unknown.sites.example.org")).text()).toBe("Not found");
  expect((await get("/api/v1/missing", "gcs.example.test")).headers.get("Content-Type")).toContain("xml");
  expect(await (await get("/api/v10/missing")).text()).toBe("404 Not Found");
});

test("a coded upload refusal keeps its reason and a problem is left intact", async () => {
  const app = api();
  app.get("/api/v1/checksum", (c) => c.json({ code: "checksum_mismatch", error: "Check the content." }, 422));
  app.get("/api/v1/coded", (c) => {
    c.header("Retry-After", "60");
    return problem(c, "upload_under_verification", "Wait.");
  });
  const checksum = await app.request("/api/v1/checksum");
  expect(await checksum.json()).toEqual({ title: "Unprocessable Content", status: 422, code: "checksum_mismatch", detail: "Check the content." });
  const coded = await app.request("/api/v1/coded");
  expect(coded.status).toBe(409);
  expect(coded.headers.get("Retry-After")).toBe("60");
  expect(await coded.json()).toEqual({ title: "Conflict", status: 409, code: "upload_under_verification", detail: "Wait." });
});

test("only a malformed JSON exception gets the parsing code", async () => {
  const app = api();
  app.post("/api/v1/invalid", () => { throw new HTTPException(400, { message: "private" }); });
  app.post("/api/v1/unexpected", () => new Response('{"error":"private"}', { status: 400 }));
  app.post("/api/v1/broken", () => new Response("{", { status: 400, headers: { "Content-Type": "application/json" } }));
  for (const path of ["invalid", "unexpected", "broken"]) {
    const res = await app.request("/api/v1/" + path, { method: "POST" });
    expect(await res.json()).toEqual({ status: 400, title: "Bad Request", code: "bad_request", detail: "The request failed." });
  }
  const malformed = await app.request("/api/v1/assets/uploads", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
  expect(await malformed.json()).toMatchObject({ status: 400, code: "invalid_json" });
});

test("the API prefix is a segment, including on a request without a route", async () => {
  const app = api();
  for (const path of ["/api/v1", "/api/%761/unknown"]) {
    const res = await app.request(path);
    expect(await res.json()).toMatchObject({ status: 404, code: "route_not_found" });
    expect(res.headers.has("Allow")).toBe(false);
  }
});

test("a method refusal names exactly the methods that answer the path", async () => {
  const res = await api().request("/api/v1/health", { method: "PUT" });
  expect(res.headers.get("Allow")).toBe("GET, HEAD");
  expect(await res.json()).toMatchObject({ status: 405, code: "method_not_allowed" });
});
