import type { Context, Handler, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { findTargetHandler } from "hono/utils/handler";
import { type HandlerUniqueProperty, uniqueSymbol, validator } from "hono-openapi";
import { z } from "zod";
import { MAX_FIELD_ERRORS } from "../shared/api";
import { invalidField, invalidRequest, problem } from "./errors";
import { bindsCaller } from "./tenancy/middleware";

// Standard Schema exposes the message, while Zod also supplies a code and a path.
const issues = z.array(z.object({
  path: z.array(z.union([z.string(), z.number()])), code: z.string(), message: z.string(),
  keys: z.array(z.string()).optional(),
}));

function validate<T extends "param" | "query" | "json">(target: T) {
  return <S extends z.ZodObject>(schema: S) => validator(target, schema, (result) => {
    if (!result.success) return invalidRequest(issues.parse(result.error));
  });
}

export const param = validate("param");

function hasBody(c: Context) {
  return c.req.raw.body !== null && c.get("bodyBytes") !== 0;
}

// Match Hono's JSON validator, including structured suffixes and media type parameters.
export function jsonContent(c: Context, optional = false): boolean | Response {
  const type = c.req.header("Content-Type") ?? "";
  if (!type.includes(",") && /^application\/([\w.-]+\+)?json$/i.test(type.split(";", 1)[0].trim())) return true;
  if (hasBody(c)) return problem(c, "unsupported_media_type", "Send JSON with Content-Type: application/json.");
  return optional ? false : invalidField(c, "body", "A JSON body is required.");
}

export function jsonBody<S extends z.ZodObject>(schema: S, options?: { optional: true }) {
  const parse = validate("json")(schema);
  const check: typeof parse = async (c, next) => {
    const content = jsonContent(c, options?.optional);
    return content instanceof Response ? content : parse(c, next);
  };
  // Preserve the validator metadata used by the route matcher and OpenAPI.
  return Object.assign(check, parse);
}

function readsBody(handler: Handler) {
  const meta: HandlerUniqueProperty | undefined = Reflect.get(findTargetHandler(handler), uniqueSymbol);
  return meta && ("spec" in meta ? meta.spec.requestBody : meta.target === "json");
}

const queryNames = new WeakMap<object, Set<string>>();

export function query<S extends z.ZodObject>(schema: S) {
  const handler = validate("query")(schema);
  queryNames.set(handler, new Set(Object.keys(schema.shape)));
  return handler;
}

export const refuseUnknown: MiddlewareHandler = async (c, next) => {
  if (c.req.method === "OPTIONS" || !bindsCaller(c.req.path)) return next();
  const routes = matchedRoutes(c);
  // A literal route can match before a parameterized one. Only the first operation runs.
  const operation = routes.find((route) => route.method !== "ALL");
  if (!operation) return next();

  if (["POST", "PUT", "PATCH", "DELETE"].includes(operation.method)) {
    for (const field of ["If-Match", "Idempotency-Key"]) {
      if (c.req.raw.headers.has(field)) {
        return invalidField(c, field, `${field} is not supported yet. The request was not carried out.`, "not_supported");
      }
    }
    if (hasBody(c) && !routes.some(({ path, handler }) => path === operation.path && readsBody(handler))) {
      return invalidField(c, "body", "This operation does not accept a body.");
    }
  }

  if (c.req.url.includes("?")) {
    let allowed: Set<string> | undefined;
    for (const { path, handler } of routes) {
      if (path === operation.path) allowed ??= queryNames.get(findTargetHandler(handler));
    }
    const unknown = new Set<string>();
    for (const name of new URL(c.req.url).searchParams.keys()) {
      if (!allowed?.has(name)) unknown.add(name);
      if (unknown.size === MAX_FIELD_ERRORS) break;
    }
    if (unknown.size) return invalidRequest([{ path: [], code: "unrecognized_keys", message: "Unknown field.", keys: [...unknown] }]);
  }
  return next();
};
