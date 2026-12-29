import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { expect, onTestFinished, test, vi } from "vitest";
import { buildNodeRuntime } from "../runtime/node/deps";
import { createApp } from "./app";
import { QuotaExceeded } from "./usage/quota";
import { TenancyUnavailableError, UnknownAccountError } from "./tenancy/port";
import { withDetail } from "./errors.testing";
import { invalidField, problem } from "./errors";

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
  const body = await refused.json();
  expect(body).toEqual(withDetail(expect.any(String), refused.status));
  expect(body).toHaveProperty("code", "invalid_session");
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
  const verification = { type: "TXT" as const, record: "example", value: "test" };
  const cname = { target: "site.example" };
  app.get("/api/v1/host", (c) => {
    c.header("X-Session-Id", "session");
    c.header("WWW-Authenticate", "Bearer");
    c.header("Content-Length", "10");
    return problem(c, "domain_not_verified", "Verify", { verification, cname });
  });
  const host = await app.request("/api/v1/host");
  expect(host.headers.get("X-Session-Id")).toBe("session");
  expect(host.headers.get("WWW-Authenticate")).toBe("Bearer");
  expect(host.headers.has("Content-Length")).toBe(false);
  expect(await host.json()).toEqual({ title: "Conflict", status: 409, code: "domain_not_verified", detail: "Verify", verification, cname });
});

function captureErrors() {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  return log;
}

test.each([
  new HTTPException(418, { message: "private" }),
  new HTTPException(400, { message: "private" }),
  new HTTPException(409, { message: "Malformed JSON in request body" }),
  new HTTPException(409, { message: "Invalid Content-Type" }),
  new HTTPException(400, { res: new Response('{"error":"private"}', { status: 400 }) }),
  new HTTPException(400, { res: new Response("{", { status: 400, headers: { "Content-Type": "application/json" } }) }),
  new HTTPException(409, { res: Response.json({ code: "checksum_mismatch", error: "private" }, { status: 409 }) }),
  Object.assign(new Error("Malformed JSON in request body"), { status: 400, getResponse: () => new Response(null, { status: 400 }) }),
])("an unrecognized exception is logged once and returns a generic problem (%#)", async (error) => {
  const log = captureErrors();
  const app = api();
  app.get("/api/v1/exception", () => { throw error; });
  const res = await app.request("/api/v1/exception");
  expect(log).toHaveBeenCalledExactlyOnceWith(error);
  expect(log.mock.calls[0][0]).toBe(error);
  expect(res.status).toBe(500);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await res.json()).toEqual({ title: "Internal Server Error", status: 500, code: "internal_error", detail: "Internal server error." });
});

test("an exception keeps its response headers without a stale body length", async () => {
  const log = captureErrors();
  const app = api();
  app.get("/api/v1/exception", () => {
    const headers = { "Retry-After": "60", "Content-Length": "7", "Content-Encoding": "gzip" };
    throw new HTTPException(503, { res: new Response("private", { status: 503, headers }) });
  });
  const res = await app.request("/api/v1/exception");
  expect(log).toHaveBeenCalledTimes(1);
  expect(res.headers.get("Retry-After")).toBe("60");
  expect(res.headers.has("Content-Length")).toBe(false);
  expect(res.headers.has("Content-Encoding")).toBe(false);
  expect(await res.json()).toMatchObject({ status: 500, code: "internal_error" });
});

test.each([
  ["Malformed JSON in request body", 400, "invalid_json"],
  ["Invalid Content-Type", 415, "unsupported_media_type"],
] as const)("a recognized request error stays out of the log (%s)", async (message, status, code) => {
  const log = captureErrors();
  const app = api();
  app.get("/api/v1/invalid", () => { throw new HTTPException(400, { message }); });
  const res = await app.request("/api/v1/invalid");
  expect(res.status).toBe(status);
  expect(await res.json()).toMatchObject({ code });
  expect(log).not.toHaveBeenCalled();
});

test("a redirect returned by a library keeps its location without logging an error", async () => {
  const log = captureErrors();
  const app = api();
  app.get("/api/v1/moved", () => {
    throw Object.assign(new Error(), { getResponse: () => Response.redirect("https://example.test/") });
  });
  const res = await app.request("/api/v1/moved");
  expect(res.status).toBe(302);
  expect(res.headers.get("Location")).toBe("https://example.test/");
  expect(log).not.toHaveBeenCalled();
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

test("outside the REST API, malformed JSON and unexpected errors keep their text responses", async () => {
  const app = api();
  app.get("/invalid", () => { throw new HTTPException(400, { message: "Malformed JSON in request body" }); });
  app.get("/failure", () => { throw new Error("unexpected"); });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [path, status, text] of [
      ["/invalid", 400, "Malformed JSON in request body"],
      ["/failure", 500, "Internal Server Error"],
    ] as const) {
      const res = await app.request(path);
      expect(res.status).toBe(status);
      expect(res.headers.get("Content-Type")).toMatch(/^text\/plain/);
      expect(await res.text()).toBe(text);
    }
  } finally {
    log.mockRestore();
  }
});

test.each([
  ["checksum_mismatch", 422, "Unprocessable Content"],
  ["upload_under_verification", 409, "Conflict"],
  ["verification_stopped", 409, "Conflict"],
  ["blob_unavailable", 409, "Conflict"],
] as const)("an upload refusal keeps %s and its HTTP status", async (code, status, title) => {
  const app = api();
  app.get("/api/v1/upload", (c) => problem(c, code, "Upload refused."));
  const res = await app.request("/api/v1/upload");
  expect(res.status).toBe(status);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await res.json()).toEqual({ title, status, code, detail: "Upload refused." });
});

test("a problem keeps its fields and retry delay", async () => {
  const app = api();
  app.get("/api/v1/coded", (c) => {
    c.header("Retry-After", "60");
    return problem(c, "upload_under_verification", "Wait.");
  });
  const coded = await app.request("/api/v1/coded");
  expect(coded.status).toBe(409);
  expect(coded.headers.get("Retry-After")).toBe("60");
  expect(await coded.json()).toEqual({ title: "Conflict", status: 409, code: "upload_under_verification", detail: "Wait." });
});

test("only a malformed JSON exception gets the parsing code", async () => {
  const app = api();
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

test("a deeply nested invalid body returns only a short validation problem", async () => {
  const body = "[".repeat(12000) + "1" + "]".repeat(12000);
  const res = await api().request("/api/v1/assets/uploads", {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  });
  expect(res.status).toBe(400);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  const text = await res.text();
  expect(text.length).toBeLessThan(512);
  expect(JSON.parse(text)).toEqual({
    title: "Bad Request", status: 400, code: "invalid_request", detail: "Request validation failed.",
    errors: [{ field: "", code: "invalid_type", detail: expect.any(String) }],
  });
  expect(text).not.toContain("[[");
});

test("a repeated limit names the query field and omits its values", async () => {
  const first = "first-limit-value";
  const second = "second-limit-value";
  const res = await api().request(`/api/v1/assets?limit=${first}&limit=${second}`);
  expect(res.status).toBe(400);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  const text = await res.text();
  expect(text).not.toContain(first);
  expect(text).not.toContain(second);
  expect(JSON.parse(text)).toEqual({
    title: "Bad Request", status: 400, code: "invalid_request", detail: "Request validation failed.",
    errors: [{ field: "limit", code: "invalid_type", detail: expect.any(String) }],
  });
});

test("one invalid field gives its reason as the detail and keeps the response headers", async () => {
  const app = new Hono().get("/", (c) => {
    c.header("X-Session-Id", "s1");
    return invalidField(c, "cursor", "Invalid cursor");
  });
  const res = await app.request("/");
  expect(res.headers.get("X-Session-Id")).toBe("s1");
  expect(await res.json()).toEqual({
    title: "Bad Request", status: 400, code: "invalid_request", detail: "Invalid cursor",
    errors: [{ field: "cursor", code: "invalid_value", detail: "Invalid cursor" }],
  });
});

test("a problem has no legacy error field and agrees with the HTTP status", () => {
  const body = { title: "Not Found", code: "asset_not_found", detail: "Asset not found", status: 404 };
  expect(body).toEqual(withDetail(body.detail, 404));
  expect(body).not.toEqual(withDetail(body.detail, 401));
  expect({ ...body, error: "" }).not.toEqual(withDetail(body.detail));
});

test.each([
  [new QuotaExceeded("project"), 413, "storage_quota_exceeded", "Storage quota exceeded for this project"],
  [new UnknownAccountError(), 401, "unknown_account", "No directory user is linked to this identity"],
  [new TenancyUnavailableError("down"), 503, "authorization_unavailable", "Authorization service unavailable"],
] as const)("%s keeps its API and non-API formats", async (error, status, code, detail) => {
  const { deps } = buildNodeRuntime({ BASE_URL: "https://api.example.test" });
  const fail = async (): Promise<never> => { throw error; };
  deps.tenancy.enter = fail;
  deps.siteHosts.find = fail;
  const app = createApp({ ...deps, siteHostSuffix: ".sites.example.org" });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const url of ["/api/v1/me", "/files/a", "/api/internal/jobs", "https://example.sites.example.org/api/v1/me"]) {
      const res = await app.request(url, { headers: { Host: new URL(url, deps.baseUrl).host } });
      expect(res.status, url).toBe(status);
      expect(res.headers.get("Retry-After")).toBe(status === 503 ? "5" : null);
      if (url === "/api/v1/me") {
        expect(res.headers.get("Content-Type")).toBe("application/problem+json");
        const body = await res.json();
        expect(body).toEqual(withDetail(detail, res.status));
        expect(body).toHaveProperty("code", code);
      } else {
        expect(await res.text(), url).toBe(JSON.stringify({ error: detail }));
      }
    }
  } finally {
    log.mockRestore();
  }
});

test("unknown names share the validation limit and never echo values or the full list", async () => {
  const body = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + "a".repeat(10000), "private-value"]));
  const res = await api().request("/api/v1/assets/uploads", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename: "a", size: -1, ...body }),
  });
  const text = await res.text();
  expect(text).not.toContain("private-value");
  expect(text.length).toBeLessThan(5000);
  expect(JSON.parse(text).errors).toMatchObject([
    { field: "size", code: "too_small" },
    ...Object.keys(body).slice(0, 19).map((key) => ({ field: key.slice(0, 128), code: "unrecognized_keys" })),
  ]);
});

test("an unknown field name ends at a Unicode character boundary", async () => {
  const field = "a".repeat(127) + "🌍";
  const res = await api().request("/api/v1/assets/uploads", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename: "a", size: 1, [field + "suffix"]: true }),
  });
  expect(await res.json()).toMatchObject({ errors: [{ field, code: "unrecognized_keys" }] });
});
