import { z } from "zod";
import { assetLayouts } from "../asset/layout";
import type { ArchiveFormat, ContainerMeta } from "../asset/model";
import type { JobRows } from "./failure-class";

const reportSchema = z.object({
  index: z.string(),
  format: z.enum(["tar", "tar.gz", "pack"]),
  pack: z.string().optional(),
  entryCount: z.number().int().nonnegative(),
  rootPrefix: z.string().max(65_535),
});

/** What the extractor says it wrote, if it can be what this row's archive gets. */
export function acceptedContainer(root: string, archiveFormat: ArchiveFormat | undefined, reported: unknown): ContainerMeta | null {
  const parsed = reportSchema.safeParse(reported);
  if (!parsed.success) return null;
  const container = parsed.data;
  if (container.index !== `${root}/_archive/container.v2`) return null;
  if (container.format === "pack") {
    const packable = archiveFormat !== undefined && archiveFormat !== "zip";
    return packable && container.pack === `${root}/_archive/pack.v1` ? container : null;
  }
  return container.pack === undefined && container.format === archiveFormat ? container : null;
}

/** Record the index the extractor wrote on the row its job reports to, so that reads can start from it. */
export function recordIndexedArchive({ asset, version }: { asset: NonNullable<JobRows["asset"]>; version: JobRows["version"] }, reported: unknown): void {
  const row = version ?? asset;
  const container = acceptedContainer(assetLayouts(asset, version)[0].root, row.archiveFormat, reported);
  if (container) row.container = container;
  else console.error(`archive index: the report for ${row.id} does not fit its archive`);
}
