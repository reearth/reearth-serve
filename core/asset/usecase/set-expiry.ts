import type { AssetMetadata } from "../model";

export type ExpiryCheckResult =
  | { ok: true }
  | { ok: false; status: 400; error: string };

/** 0 means never, and the cleanup reads a negative number the same way. */
const endOf = (expiresAt: number) => (expiresAt > 0 ? expiresAt : Infinity);

/**
 * May the expiry of `asset` become `expiresAt`? An asset without a project has
 * no owner who answers for it, so a caller can only choose an earlier time. Serve
 * itself restarts it while an extraction makes progress (ADR-010).
 */
export function checkExpiryChange(asset: Pick<AssetMetadata, "projectId" | "expiresAt">, expiresAt: number): ExpiryCheckResult {
  if (asset.projectId || endOf(expiresAt) <= endOf(asset.expiresAt)) return { ok: true };
  return { ok: false, status: 400, error: "An asset without a project can expire sooner, not later" };
}
