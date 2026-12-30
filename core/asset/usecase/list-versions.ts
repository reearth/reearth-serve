import type { Page } from "../../page";
import type { AssetVersion } from "../model";
import type { VersionStore, ListResult } from "../repository";

export async function listVersions(
  versions: VersionStore,
  assetId: string,
  options: Page,
): Promise<ListResult<AssetVersion>> {
  return versions.findByAssetId(assetId, options);
}
