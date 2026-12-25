import type { SubrequestBudget } from "../cleanup/usecase";

/** What a recount changed in one counter: signed differences, new minus old. */
export type UsageCorrection = { size: number; assets: number };

export interface UsageLedger {
  /** Scopes that have a counter or should have one, in order, after `after`. */
  listScopes(after: string, limit: number): Promise<string[]>;
  /**
   * Recounts one scope from the asset and version rows, in one statement, so a
   * write that commits at the same time is never lost. Removes the counter of
   * a project or workspace that is gone. Null when the counter was right.
   */
  recount(scope: string, now: number): Promise<UsageCorrection | null>;
  /** Assets whose project is gone. No counter holds them. */
  strandedAssets(): Promise<{ assets: number; size: number }>;
  loadPass(): Promise<string | null>;
  savePass(state: string, now: number): Promise<void>;
}

type Pass = {
  startedAt: number;
  /** The last scope handled. Null once the pass is over. */
  after: string | null;
  checked: number;
  corrected: number;
  failed: number;
  bytesAdded: number;
  bytesRemoved: number;
};

const PASS_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const SCOPES_PER_TICK = 100;

// Reading the pass, listing scopes, counting stranded assets, saving the pass.
const PASS_OVERHEAD = 4;

const newPass = (now: number): Pass =>
  ({ startedAt: now, after: "", checked: 0, corrected: 0, failed: 0, bytesAdded: 0, bytesRemoved: 0 });

function parsePass(raw: string | null): Pass | null {
  try {
    const pass = JSON.parse(raw ?? "null") as Partial<Pass> | null;
    const numbers = [pass?.startedAt, pass?.checked, pass?.corrected, pass?.failed, pass?.bytesAdded, pass?.bytesRemoved];
    const valid = numbers.every(Number.isFinite) && (pass?.after === null || typeof pass?.after === "string");
    return valid ? pass as Pass : null;
  } catch {
    return null;
  }
}

/**
 * One tick of the storage counter recount (ADR-004): a bounded number of
 * scopes, resumed from where the last tick stopped. A new pass starts at most
 * once a day.
 */
export async function reconcileUsage(ledger: UsageLedger, budget: SubrequestBudget, now = Date.now()): Promise<void> {
  if (!budget.canAfford(PASS_OVERHEAD + 1)) return;
  let pass = parsePass(await ledger.loadPass());
  budget.charge();
  if (pass?.after === null && now - pass.startedAt < PASS_INTERVAL_MS) return;
  if (!pass || pass.after === null) pass = newPass(now);

  const scopes = await ledger.listScopes(pass.after ?? "", SCOPES_PER_TICK);
  budget.charge();
  let handled = 0;
  for (const scope of scopes) {
    if (!budget.canAfford(3)) break;
    budget.charge();
    try {
      const correction = await ledger.recount(scope, now);
      if (correction) {
        pass.corrected++;
        pass.bytesAdded += Math.max(0, correction.size);
        pass.bytesRemoved += Math.max(0, -correction.size);
      }
    } catch (e) {
      // The next pass tries it again; stopping here would block every scope after it.
      pass.failed++;
      console.error("Storage usage: a counter could not be recounted:", e);
    }
    pass.checked++;
    pass.after = scope;
    handled++;
  }

  if (handled === scopes.length && scopes.length < SCOPES_PER_TICK) {
    pass.after = null;
    const stranded = await ledger.strandedAssets();
    budget.charge();
    console.log(
      `Storage usage: checked ${pass.checked} counters, corrected ${pass.corrected} ` +
      `(${pass.bytesAdded} bytes added, ${pass.bytesRemoved} removed), ${pass.failed} failed; ` +
      `${stranded.assets} assets (${stranded.size} bytes) belong to projects that no longer exist`,
    );
  }
  await ledger.savePass(JSON.stringify(pass), now);
  budget.charge();
}
