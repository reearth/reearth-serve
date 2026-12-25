import type { Denial } from "./access";
import type { AuthzRequest } from "./authorizer";

export type DecisionReport = {
  kind: AuthzRequest["resource"]["kind"];
  action: AuthzRequest["action"];
  outcome: "allowed" | Denial["reason"] | "error";
  ms: number;
};

export type OnDecision = (report: DecisionReport) => void;

/**
 * Runs one decision and reports how long it took, whatever its result.
 * A Worker's clock moves only across I/O, so `ms` there is the wait for what
 * is left of the membership read and for the check, without the CPU time between them.
 */
export async function timed<T extends { ok: true } | Denial>(
  onDecision: OnDecision | undefined,
  { kind, action }: Pick<DecisionReport, "kind" | "action">,
  decide: () => Promise<T>,
): Promise<T> {
  if (!onDecision) return decide();
  const start = Date.now();
  let outcome: DecisionReport["outcome"] = "error";
  try {
    const decision = await decide();
    outcome = decision.ok ? "allowed" : decision.reason;
    return decision;
  } finally {
    try {
      onDecision({ kind, action, outcome, ms: Date.now() - start });
    } catch (e) {
      // A report must never change the decision or hide why there is none.
      console.error("Failed to report an authorization decision:", e);
    }
  }
}

/** Names no caller, workspace or project, so the line is safe in any log. */
export function logSlowDecisions(thresholdMs: number): OnDecision {
  return ({ kind, action, outcome, ms }) => {
    if (ms >= thresholdMs) console.log(JSON.stringify({ event: "authorization_decision", kind, action, outcome, ms }));
  };
}
