import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { answerChecker } from "../e2e/answers";

const media = (schema: object, type = "application/json") => ({ content: { [type]: { schema } } });
const item = { type: "object", required: ["status"], properties: {
  status: { type: "string", "x-extensible-enum": ["ready"] },
  data: { type: "object", additionalProperties: {} },
  labels: { type: "object", additionalProperties: { type: "string" } },
  size: { type: "integer", format: "int64" },
  depth: { type: "integer", minimum: 1, maximum: 8 },
  expiresAt: { type: "integer", exclusiveMinimum: 0 },
  method: { type: "string", const: "PUT" },
  errors: { type: "array", maxItems: 1, items: { type: "string" } },
  parts: { $ref: "#/components/schemas/Count", maximum: 5 },
} };
const check = answerChecker({
  paths: {
    "/api/v1/items/{id}": { get: { responses: { 200: { $ref: "#/components/responses/Items" }, 204: {}, 404: media(item, "application/problem+json") } } },
    "/api/v1/items/list": { get: { responses: { 200: media(item, "application/x-ndjson") } } },
    "/files/{id}/{path}": { get: { responses: { 200: media({ type: "string", format: "binary" }, "*/*"), 304: {}, 416: {} } } },
  },
  components: {
    responses: { Items: media({ type: "object", properties: {
      items: { type: "array", items: { anyOf: [{ $ref: "#/components/schemas/Item" }, { type: "null" }] } },
    }, required: ["items"] }) },
    schemas: { Item: item, Count: { type: "integer" } },
  },
});

const path = "/api/v1/items/123";
const valid = { status: "ready" };
const secret = "never-print-this";
const json = (body: unknown) => check("GET", path, 200, "Application/JSON; charset=utf-8", () => Response.json(body));

test.each([
  [{ items: [], extra: secret }, "$.extra"],
  [{ items: [{ ...valid, extra: secret }] }, "$.items[0].extra"],
  [{ items: [{ status: null }] }, "$.items[0].status"],
  [{ items: [{}] }, "$.items[0].status"],
  [{ items: [{ status: secret }] }, "$.items[0].status"],
  [{ items: [{ ...valid, labels: { first: 7 } }] }, "$.items[0].labels"],
  [{ items: [{ ...valid, size: 1.5 }] }, "$.items[0].size"],
  [{ items: [{ ...valid, size: 2 ** 63 }] }, "$.items[0].size"],
  [{ items: [{ ...valid, depth: 0 }] }, "$.items[0].depth"],
  [{ items: [{ ...valid, depth: 9 }] }, "$.items[0].depth"],
  [{ items: [{ ...valid, expiresAt: 0 }] }, "$.items[0].expiresAt"],
  [{ items: [{ ...valid, method: secret }] }, "$.items[0].method"],
  [{ items: [{ ...valid, errors: [secret, secret] }] }, "$.items[0].errors"],
  [{ items: [{ ...valid, parts: 6 }] }, "$.items[0].parts"],
  [{ items: [{ ...valid, parts: secret }] }, "$.items[0].parts"],
])("rejects an invalid response at case %#", async (body, place) => {
  const issue = await json(body);
  expect(issue).toContain("GET /api/v1/items/{id} 200");
  expect(issue).toContain(place);
  expect(issue).not.toContain(secret);
});

test("compares the body of an error", async () => {
  const problem = (body: unknown) => check("GET", path, 404, "application/problem+json", () => Response.json(body));
  expect(await problem(valid)).toBeUndefined();
  expect(await problem({ ...valid, extra: secret })).toBe("GET /api/v1/items/{id} 404 $.extra: undocumented field");
});

test("an undocumented key that is no field name is not quoted", async () => {
  const issue = await json({ items: [], [`https://files.test/?token=${secret}`]: true });
  expect(issue).toBe("GET /api/v1/items/{id} 200 $.*: undocumented field");
});

test("accepts either union branch, values at their limits and arbitrary JSON in a free object", async () => {
  const limits = { size: 0, depth: 8, expiresAt: 1, method: "PUT", errors: [""], parts: 5, labels: { any: "text" } };
  const body = { items: [null, { ...valid, ...limits, depth: 1 }, { ...valid, ...limits, data: { nested: [null, { extra: true }] } }] };
  expect(await json(body)).toBeUndefined();
});

test("checks every line of NDJSON and never quotes malformed input", async () => {
  const lines = (text: string) => check("GET", "/api/v1/items/list", 200, "application/x-ndjson", () => new Response(text));
  const first = JSON.stringify(valid) + "\n";
  expect(await lines(first + first)).toBeUndefined();
  expect(await lines(first + "{}")).toContain("line 2");
  expect(await lines(first + JSON.stringify(valid))).toContain("line 2: expected a line break");
  const issue = await lines(first + secret);
  expect(issue).toContain("line 2");
  expect(issue).not.toContain(secret);
});

test("rejects undocumented API operations, statuses and media types without reading a body", async () => {
  const unread = () => { throw new Error("body read"); };
  expect(await check("GET", "/api/v1/unlisted", 200, "application/json", unread)).toContain("undocumented");
  expect(await check("GET", path, 201, "application/json", unread)).toContain("201");
  expect(await check("GET", path, 200, "text/plain", unread)).toContain("application/json");
  expect(await check("HEAD", path, 201, "application/json", unread)).toContain("201");
  expect(await check("HEAD", path, 200, "application/json", unread)).toBeUndefined();
  expect(await check("GET", path, 204, null, unread)).toBeUndefined();
  expect(await check("GET", "/files/123/a/b", 304, null, unread)).toBeUndefined();
  expect(await check("GET", "/files/123/a/b", 200, "application/json", unread)).toBeUndefined();
});

test("an answer documented without content has no body, whatever its media type", async () => {
  const ask = (method: string, body: string) => check(method, "/files/123/a", 416, "text/plain", () => new Response(body));
  expect(await ask("GET", "")).toBeUndefined();
  expect(await ask("HEAD", "")).toBeUndefined();
  const issue = await ask("GET", secret);
  expect(issue).toContain("416: expected no body");
  expect(issue).not.toContain(secret);
});

test("lets through only the answers the document leaves out on purpose", async () => {
  const ask = (method: string, path: string, status = 200) => check(method, path, status, null, () => { throw new Error("body read"); });
  for (const [method, target, status] of [
    ["GET", "/api/v1/doc"], ["HEAD", "/api/v1/docs"], ["GET", "/files/123"], ["GET", "/files/123/", 301],
    ["POST", "/files/123/_serve/auth", 303], ["OPTIONS", "/files/123/a", 204], ["OPTIONS", "/api/v1/assets/123/signed-urls", 204],
    ["PUT", path, 405], ["GET", "/api/v1/absent/items", 404],
  ] as const) expect(await ask(method, target, status), `${method} ${target}`).toBeUndefined();
  for (const [method, target, status] of [
    ["POST", "/api/v1/doc"], ["POST", "/files/123/a"], ["OPTIONS", path, 204], ["PUT", path, 404],
    ["GET", "/api/v1/absent/items"], ["GET", "/api/v1/unlisted", 404],
  ] as const) expect(await ask(method, target, status), `${method} ${target}`).toContain("undocumented operation");
});

test("every schema keyword the document uses for an answer is one the comparison knows", () => {
  const load = (schema: object) => () => answerChecker({
    paths: { "/items": { get: { responses: { 200: media({ type: "array", items: { anyOf: [{ $ref: "#/components/schemas/Item" }] } }) } } } },
    components: { responses: {}, schemas: { Item: { type: "object", properties: { nested: schema } } } },
  });
  expect(load({ type: "string" })).not.toThrow();
  for (const [schema, keyword] of [
    [{ type: "string", pattern: "^a$" }, "pattern"], [{ type: "string", format: "date-time" }, "format date-time"],
    [{ type: "object", propertyNames: { type: "string", maxLength: 3 } }, "maxLength of propertyNames"],
    [{ type: "object", propertyNames: { type: "string", enum: ["a"] } }, "enum of propertyNames"],
    [{ type: "object", additionalProperties: { oneOf: [] } }, "oneOf"],
  ] as const) expect(load(schema)).toThrow(`does not know the schema keyword ${keyword}`);

  const doc = JSON.parse(readFileSync(new URL("../docs/openapi.json", import.meta.url), "utf8"));
  expect(() => answerChecker(doc)).not.toThrow();
});
