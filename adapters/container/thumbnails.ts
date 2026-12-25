import type { FileStorage } from "../../core/asset/repository";
import { legacyThumbKey, versionThumbKey } from "../../core/asset/usecase/shared";
import type { ThumbnailGeneratorParams } from "../../core/container/port";
import { PermanentThumbnailFailure } from "../../core/thumbnail/port";
import { THUMBNAIL_SIZES, thumbnailFilename, type ThumbnailSize } from "../../core/thumbnail/sizes";

/** How the container ends for a source it would refuse again; see `container/thumbnail/oneshot.go`. */
export const REFUSED_STATUS = 65;

/** What a run that ended with `status` did, for a launcher that sees no more of it than that. */
export async function thumbnailResult(
  storage: Pick<FileStorage, "head">,
  { assetId, versionId }: ThumbnailGeneratorParams,
  { status, reason }: { status: number; reason: string },
): Promise<{ sizes: ThumbnailSize[] }> {
  if (status === REFUSED_STATUS) throw new PermanentThumbnailFailure(reason || "the container refused the image");
  if (status !== 0) throw new Error(`the thumbnail container ended with status ${status}: ${reason}`);

  // One source always gives the same sizes, so what an earlier run left is not a different set.
  const written = await Promise.all(THUMBNAIL_SIZES.map(async (size) => {
    const name = thumbnailFilename(size);
    const key = versionId ? versionThumbKey(assetId, versionId, name) : legacyThumbKey(assetId, name);
    return (await storage.head(key)) !== null;
  }));
  const sizes = THUMBNAIL_SIZES.filter((_, i) => written[i]);
  if (sizes.length === 0) throw new Error("the thumbnail container wrote nothing");
  return { sizes };
}
