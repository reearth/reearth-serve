/**
 * The original upload as version 0 (ADR-005): the setting, and the cron step
 * that gives existing assets the ID, or takes it back.
 *
 * An ID that a row already has is honoured under every mode. The mode only
 * decides whether new IDs are given out.
 */
import type { SubrequestBudget } from "../cleanup/usecase";
import { OWN_PREFIX_SINCE } from "./usecase/resolve-version";

/** `ORIGINAL_VERSIONS`. */
export type OriginalVersionsMode = "off" | "on" | "undo";

export function parseOriginalVersions(value: string | undefined): OriginalVersionsMode {
  if (value === "on" || value === "undo") return value;
  if (value && value !== "off") console.error(`ORIGINAL_VERSIONS: "${value}" is not off, on or undo; using off`);
  return "off";
}

export interface OriginalVersionStore {
  /**
   * Give up to `limit` assets the ID of their version 0, oldest first, and
   * return how many got one. Skips an asset that may hold files a later
   * archive version left under the asset's own prefix: one with an extracted
   * archive version, present or deleted, from before `sharedPrefixBefore`.
   */
  assign(limit: number, sharedPrefixBefore: number): Promise<number>;
  /** How many assets `assign` skips. */
  countSkipped(sharedPrefixBefore: number): Promise<number>;
  /**
   * Take the ID back from up to `limit` assets, together with an
   * `activeVersionId` that names it, and return how many had one. An asset
   * whose version 0 was deleted keeps the ID: its bytes cannot come back.
   */
  undo(limit: number): Promise<number>;
}

export interface OriginalVersions {
  mode: OriginalVersionsMode;
  store: OriginalVersionStore;
}

const ROWS_PER_STEP = 500;
const STEPS_PER_RUN = 4;
// One read of the rows, one batch that changes them.
const SUBREQUESTS_PER_STEP = 2;

/** One cron step. Every step stands alone, so a run can stop anywhere and the next one goes on from there. */
export async function maintainOriginalVersions({ mode, store }: OriginalVersions, budget: SubrequestBudget): Promise<number> {
  if (mode === "off") return 0;
  let changed = 0;
  for (let i = 0; i < STEPS_PER_RUN && budget.canAfford(SUBREQUESTS_PER_STEP); i++) {
    const rows = mode === "on" ? await store.assign(ROWS_PER_STEP, OWN_PREFIX_SINCE) : await store.undo(ROWS_PER_STEP);
    budget.charge(SUBREQUESTS_PER_STEP);
    changed += rows;
    if (rows < ROWS_PER_STEP) break;
  }
  if (changed > 0) {
    console.log(`Original versions: ${changed} assets ${mode === "on" ? "given" : "without"} a version 0`);
    if (mode === "on" && budget.canAfford(1)) {
      const skipped = await store.countSkipped(OWN_PREFIX_SINCE);
      budget.charge();
      if (skipped > 0) console.warn(`Original versions: ${skipped} assets skipped, their files may be mixed with a later version's (ADR-005)`);
    }
  }
  return changed;
}
