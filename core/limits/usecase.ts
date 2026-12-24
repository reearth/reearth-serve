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
    for (const grant of grants) await limits.refund(grant);
  };
  for (const rule of rules) {
    const result = await limits.take(rule, now);
    if (!result.ok) {
      await refund();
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
