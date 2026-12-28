import { Hono } from "hono";
import { expect, test } from "vitest";
import { z } from "zod";
import { buildNodeRuntime } from "../runtime/node/deps";
import { createApp } from "./app";
import { expectProblem } from "./errors.testing";
import { jsonBody, query } from "./request";

const api = () => createApp(buildNodeRuntime({ BASE_URL: "http://localhost" }).deps);

test("query errors name distinct parameters in order and bound the answer", async () => {
  const prefix = "a".repeat(127) + "🌎";
  const names = ["projectid", "constructor", "__proto__", "", prefix + "xx", ...Array.from({ length: 20 }, (_, i) => String(i))];
  const params = new URLSearchParams("projectId=a&project%69d=x");
  for (const name of names) params.append(name, "private-value");
  const res = await api().request("/api/v1/assets?" + params);
  const body = await expectProblem(res, 400, "invalid_request");
  expect(body).toHaveProperty("errors", names.slice(0, 20).map((name) => ({
    field: name.startsWith(prefix) ? prefix : name, code: "unrecognized_keys", detail: "Unknown field.",
  })));
  expect(JSON.stringify(body)).not.toContain("private-value");
});

test("method-specific API routes have no wildcard that can match another operation", () => {
  const wildcards = api().routes.filter(({ method, path }) =>
    method !== "ALL" && path.startsWith("/api/v1/") && path.includes("*"));
  expect(wildcards.map(({ method, path }) => `${method} ${path}`)).toEqual([]);
});

test("only the first matching operation determines the accepted names", async () => {
  const app = api();
  const routes = new Hono();
  routes.onError((_, c) => c.text("error", 500));
  routes.get("/list", (c) => c.text("list"));
  routes.get("/:id", query(z.object({ name: z.string() })), (c) => c.text(c.req.valid("query").name));
  app.route("/api/v1/new", routes);
  expect(await (await app.request("/api/v1/new/one?name=ok")).text()).toBe("ok");
  expect((await app.request("/api/v1/new/list?name=x")).status).toBe(400);
});

test("only writes reject the two headers, and HEAD validates like GET", async () => {
  const app = api();
  app.options("/api/v1/new", (c) => c.body(null, 204));
  app.post("/api/v1/new", (c) => c.body(null, 204));
  expect((await app.request("/api/v1/new?x", { method: "OPTIONS" })).status).toBe(204);
  expect((await app.request("/api/v1/new", { method: "POST", headers: { "X-Other": "a" } })).status).toBe(204);
  const headers = { "If-Match": "*", "Idempotency-Key": "key" };
  for (const method of ["GET", "HEAD"]) {
    expect((await app.request("/api/v1/assets?limit=2", { method, headers })).status).toBe(200);
    expect((await app.request("/api/v1/assets?LIMIT=2", { method, headers })).status).toBe(400);
  }
  expect((await app.request("/api/v1/assets/no/signed-urls?x", { method: "OPTIONS" })).status).toBe(204);
  expect((await app.request("/api/v1/assets?x", { method: "OPTIONS" })).status).toBe(405);
  expect((await app.request("/api/v1/absent?x", { method: "POST", headers })).status).toBe(404);
  expect((await app.request("/api/v1/assets?x", { method: "PUT", headers })).status).toBe(405);
  for (const name of ["health", "doc", "docs"]) {
    expect((await app.request("/api/v1/" + name + "?x")).status).toBe(200);
  }
});

test.each([false, true])("a body belongs only to the first operation (custom error handler: %s)", async (customError) => {
  const app = api();
  const routes = new Hono();
  if (customError) routes.onError((_, c) => c.text("error", 500));
  routes.post("/action", (c) => c.body(null, 204));
  routes.post("/:id", jsonBody(z.object({})), (c) => c.body(null, 204));
  app.route("/api/v1/new", routes);
  const init = { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } };
  expect((await app.request("/api/v1/new/one", init)).status).toBe(204);
  await expectProblem(await app.request("/api/v1/new/action", init), 400, "invalid_request", "body");
});
