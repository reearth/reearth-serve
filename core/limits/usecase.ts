import { MAX_WINDOW_MS, type LimitGrant, type LimitResult, type LimitRule, type RequestLimits } from "./port";

export type AllLimitsResult =
  | { ok: true; refund(): Promise<void> }
  | Extract<LimitResult, { ok: false }>;

/**
 * Takes every rule or none: a refusal gives back the ones already taken, so a
 * request refused by the last rule does not count against the first.
 */
export async function takeAll(limits: RequestLimits, rules: LimitRule[], now: number): Promise<AllLimitsResult> {
  const grants: LimitGrant[] = [];
  const refund = async () => {
    const results = await Promise.allSettled(grants.map((grant) => limits.refund(grant)));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  };
  // A refund that fails only leaves the request counted, so it must not replace the answer.
  const giveBack = () => refund().catch((e: unknown) => console.error("Failed to refund a refused request:", e));
  for (const rule of rules) {
    const result = await limits.take(rule, now).catch(async (e: unknown) => {
      await giveBack();
      throw e;
    });
    if (!result.ok) {
      await giveBack();
      return result;
    }
    grants.push(result.grant);
  }
  return { ok: true, refund };
}

/** For the cron. */
export async function purgeRequestLimits(limits: RequestLimits, now: number = Date.now()): Promise<number> {
  return limits.purge(now - MAX_WINDOW_MS);
}
