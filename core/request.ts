import { validator } from "hono-openapi";
import { z } from "zod";
import { invalidRequest } from "./errors";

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
export const query = validate("query");
export const jsonBody = validate("json");
