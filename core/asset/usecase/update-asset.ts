import { notFoundRefusal, type Refusal } from "../../errors";
import type { AssetPatch, MetadataStore, VersionStore } from "../repository";
import { checkExpiryChange, type ExpiryCheckResult } from "./set-expiry";

/** Whether `versionId` can become the active version of the asset. Null, which stands for the latest one, always can. */
export async function canActivate(versions: VersionStore, id: string, versionId: string | null | undefined): Promise<boolean> {
  return versionId == null || (await versions.find(versionId))?.assetId === id;
}

/**
 * Null when the asset is gone by the time of the write. A patch without fields has no write to
 * tell. The expiry is checked again in the write, because another request may have moved it since the
 * caller's check.
 */
export async function updateAsset(
  metadata: MetadataStore,
  versions: VersionStore,
  id: string,
  patch: AssetPatch,
): Promise<ExpiryCheckResult | Refusal | null> {
  if (!(await canActivate(versions, id, patch.activeVersionId))) return notFoundRefusal("version_not_found");

  const updatePatch: AssetPatch = {};
  if (patch.description !== undefined) updatePatch.description = patch.description;
  if (patch.userMeta !== undefined) updatePatch.userMeta = patch.userMeta;
  if (patch.activeVersionId !== undefined) updatePatch.activeVersionId = patch.activeVersionId;
  if (patch.expiresAt !== undefined) updatePatch.expiresAt = patch.expiresAt;
  if (patch.spa !== undefined) updatePatch.spa = patch.spa;

  while (!(await metadata.update(id, updatePatch, { checkExpiry: true }))) {
    const asset = await metadata.find(id);
    if (!asset || patch.expiresAt === undefined) return null;
    const check = checkExpiryChange(asset, patch.expiresAt);
    if (!check.ok) return check;
  }
  return { ok: true };
}
