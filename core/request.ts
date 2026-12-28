import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { findTargetHandler } from "hono/utils/handler";
import { validator } from "hono-openapi";
import { z } from "zod";
import { MAX_FIELD_ERRORS } from "../shared/api";
import { invalidField, invalidRequest } from "./errors";
import { bindsCaller } from "./tenancy/middleware";

// Standard Schema exposes the message, while Zod also supplies a code and a path.
const issues = z.array(z.object({
  path: z.array(z.union([z.string(), z.number()])), code: z.string(), message: z.string(),
  keys: z.array(z.string()).optional(),
}));

type QuerySchema = z.ZodObject | z.ZodPipe<z.ZodObject>;

function validate<T extends "param" | "query" | "json">(target: T) {
  return <S extends T extends "query" ? QuerySchema : z.ZodObject>(schema: S) => validator(target, schema, (result) => {
    if (!result.success) return invalidRequest(issues.parse(result.error));
  });
}

export const param = validate("param");
export const jsonBody = validate("json");

const queryNames = new WeakMap<object, Set<string>>();

export function query<S extends QuerySchema>(schema: S) {
  const handler = validate("query")(schema);
  const input = schema instanceof z.ZodObject ? schema : schema.in;
  queryNames.set(handler, new Set(Object.keys(input.shape)));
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
