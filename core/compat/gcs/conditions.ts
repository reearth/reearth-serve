import type { Context } from "hono";
import type { CompatError, ObjectInfo, Result } from "../model";
import type { GcsEnv } from "./auth";

type Conditions = { generation?: bigint; ifGenerationMatch?: bigint; ifGenerationNotMatch?: bigint };

export function conditionsOf(c: Context<GcsEnv>): Result<Conditions | undefined> {
  const query = new URL(c.req.url).searchParams;
  const headers = c.req.raw.headers;
  if (query.has("ifMetagenerationMatch") || query.has("ifMetagenerationNotMatch")
    || headers.has("x-goog-if-metageneration-match") || headers.has("x-goog-if-metageneration-not-match")
    || headers.has("x-goog-if-generation-not-match")) {
    return { ok: false, error: { code: "not_implemented", what: "metageneration or XML not-match conditions" } };
  }
  const header = headers.get("x-goog-if-generation-match");
  const conditions: Conditions = {};
  for (const name of ["generation", "ifGenerationMatch", "ifGenerationNotMatch"] as const) {
    const values = query.getAll(name);
    if (name === "ifGenerationMatch" && header !== null) values.push(header);
    if (!values.length) continue;
    if (values.length !== 1 || !/^\d{1,19}$/.test(values[0]) || BigInt(values[0]) > 9223372036854775807n) {
      return { ok: false, error: { code: "invalid", message: `Invalid ${name}.` } };
    }
    conditions[name] = BigInt(values[0]);
  }
  return { ok: true, value: Object.keys(conditions).length ? conditions : undefined };
}

export function violated(conditions: Conditions | undefined, info: ObjectInfo): CompatError | null;
export function violated(conditions: Conditions | undefined, info: ObjectInfo, read: true): CompatError | "not_modified" | null;
export function violated(conditions: Conditions | undefined, info: ObjectInfo, read = false): CompatError | "not_modified" | null {
  if (!conditions) return null;
  const current = BigInt(info.generation);
  const { generation, ifGenerationMatch, ifGenerationNotMatch } = conditions;
  if (generation !== undefined && generation !== current) return { code: "no_such_key" };
  if (ifGenerationMatch !== undefined && ifGenerationMatch !== current) return { code: "precondition_failed" };
  if (ifGenerationNotMatch === current) return read ? "not_modified" : { code: "precondition_failed" };
  return null;
}
