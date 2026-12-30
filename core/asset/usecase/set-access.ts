/**
 * Setting an asset's access mode (ADR-013 B7, ADR-014 §1).
 *
 * Split out of `updateAsset` because it is the one field of the PATCH body
 * that is not a plain column write: it hashes, it bumps a counter, it refuses
 * demo assets, and it needs the deployment secret to exist before it can
 * promise anything. `updateAsset` keeps its shape and this runs beside it.
 */

import type { Refusal } from "../../errors";
import type { AssetMetadata } from "../model";
import type { MetadataStore, OpenAccess } from "../repository";
import { hashPassword } from "../../access/password";

export type SetAccessResult = { ok: true } | Refusal;

type AccessChanged = { ok: false; code: "access_changed" };
type AccessOptions = { signingSecret: string | undefined; iterations?: number };

export type SetAccessInput =
  | { access: "public" }
  | { access: "restricted" }
  | { access: "password"; password: string };

/**
 * Apply an access change to `asset`.
 *
 * - **Project assets only.** A demo asset is anonymous, lives an hour and has
 *   no accountable owner to hold a password or a project to rate-limit
 *   against, so protecting one would be a promise nothing backs.
 * - **`restricted` takes any project asset** (ADR-014 §1) and needs no
 *   `SIGNING_SECRET`: a member proves access with a bearer, which Serve
 *   verifies without a secret of its own.
 * - **`password` takes archive assets only.** B7 is the *hosting* flavour
 *   of access control, a password on a site a person opens in a browser, and
 *   the same rule already governs named sites (`names require an archive
 *   asset`, `core/site/usecase.ts`). ADR-014 §1 keeps it that way.
 * - **`SIGNING_SECRET` must exist.** Without it the cookie cannot be minted,
 *   so the asset would be protected and unreachable — better to refuse the
 *   change than to create that state.
 * - **Every set bumps the version** (the store does the incrementing),
 *   including re-setting the same password: the point of a rotation is that
 *   outstanding cookies stop working, and comparing the new password against
 *   the old hash to decide would be both slower and a worse default.
 */
export function setAssetAccess(
  metadata: MetadataStore, asset: AssetMetadata, input: SetAccessInput, opts: AccessOptions & { from: OpenAccess },
): Promise<SetAccessResult | AccessChanged>;
export function setAssetAccess(
  metadata: MetadataStore, asset: AssetMetadata, input: SetAccessInput, opts: AccessOptions & { from?: never },
): Promise<SetAccessResult>;
export async function setAssetAccess(
  metadata: MetadataStore,
  asset: AssetMetadata,
  input: SetAccessInput,
  opts: AccessOptions & { from?: OpenAccess },
): Promise<SetAccessResult | AccessChanged> {
  if (!asset.projectId) {
    return { ok: false, code: "asset_without_project", detail: "protection requires a project asset" };
  }

  // Unprotecting is always allowed: a row that somehow became protected must
  // never be stuck that way because it fails a check the password path applies.
  if (input.access !== "password") {
    if (opts.from === undefined) {
      await metadata.setProtection(asset.id, { access: input.access });
      return { ok: true };
    }
    if (await metadata.setAccessIfStill(asset.id, opts.from, input.access)) return { ok: true };
    return { ok: false, code: "access_changed" };
  }

  if (asset.type !== "archive") {
    return { ok: false, code: "asset_not_archive", detail: "protection is available for site (archive) assets only" };
  }

  if (!opts.signingSecret) {
    return { ok: false, code: "password_protection_unavailable", detail: "Password protection is not configured" };
  }

  const { hash, salt } = await hashPassword(input.password, { iterations: opts.iterations });
  await metadata.setProtection(asset.id, { access: "password", hash, salt });
  return { ok: true };
}
