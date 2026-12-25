import type { Context, Env, MiddlewareHandler } from "hono";
import { constantTimeEqual } from "../access/password";

const MIN_SECRET_LENGTH = 32;

/** Null when the value is not text or too short to be a secret: then no request is let in. */
export function operatorSecret(value: string | undefined): string | null {
  const secret = typeof value === "string" ? value.trim() : "";
  return secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

export type ErasureSecretEnv = { EVENT_ERASURE_SECRET?: string; INTERNAL_API_SECRET?: string };

/** Null also when the value is the internal API's secret: an erasure is for the operator alone. */
export function parseErasureSecret(env: ErasureSecretEnv): string | null {
  const secret = operatorSecret(env.EVENT_ERASURE_SECRET);
  return secret === operatorSecret(env.INTERNAL_API_SECRET) ? null : secret;
}

export function requireOperator<E extends Env>(setting: string, secretOf: (c: Context<E>) => string | null): MiddlewareHandler<E> {
  return async (c, next) => {
    const secret = secretOf(c);
    if (secret === null) return c.json({ error: `${setting} is not configured` }, 503);
    const token = /^Bearer (.+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
    if (!token || !constantTimeEqual(token, secret)) return c.json({ error: "Unauthorized" }, 401);
    await next();
  };
}
