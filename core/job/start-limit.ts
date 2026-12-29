import type { Context } from "hono";
import type { RequestLimits } from "../limits/port";
import { problem } from "../errors";
import { jsonError } from "../openapi";
import type { AppEnv } from "../types";

const HOUR_MS = 60 * 60 * 1000;

/** Enough to try again at once, change a setting and try once more. A run can keep a container busy for hours. */
export const STARTS_PER_HOUR = 3;

export type StartResult =
  | { ok: true }
  | { ok: false; reason: "changed" }
  | { ok: false; reason: "limited"; retryAfterSeconds: number };

/**
 * Starts a job over at the request of a user, by whichever route, unless that
 * was done too often. `save` stores the restarted job, and answers false when
 * the job changed meanwhile, which does not count as a start.
 */
export async function startOver(limits: RequestLimits, jobId: string, save: () => Promise<boolean>): Promise<StartResult> {
  const taken = await limits.take({ key: `job-start:${jobId}`, limit: STARTS_PER_HOUR, windowMs: HOUR_MS }, Date.now());
  if (!taken.ok) return { ok: false, reason: "limited", retryAfterSeconds: taken.retryAfterSeconds };
  if (await save()) return { ok: true };
  // If this fails, the request only stays counted.
  await limits.refund(taken.grant).catch((e: unknown) => console.error(`Failed to refund a start of job ${jobId}:`, e));
  return { ok: false, reason: "changed" };
}

export function tooManyStarts(c: Context<AppEnv>, retryAfterSeconds: number) {
  c.header("Retry-After", String(retryAfterSeconds));
  return problem(c, "rate_limited", "The job was started again too often; wait for Retry-After");
}

export const tooManyStartsSpec = (job: "job" | "extraction job") => ({
  ...jsonError(`The ${job} was already started again ${STARTS_PER_HOUR} times this hour`),
  headers: { "Retry-After": { description: "Seconds until a request is accepted again", schema: { type: "string" as const } } },
});
