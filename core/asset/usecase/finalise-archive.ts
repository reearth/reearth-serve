import {
  buildContainerIndex,
  createArchiveCache,
  type ArchiveCache,
  type ArchiveSource,
  type ContainerLimits,
  type ContainerOutcome,
} from "../../archive";
import { readSiteHostingInPlace } from "../../site/hosting";
import type { ArchiveFormat, ContainerMeta, SiteHosting } from "../../../shared/api";
import { BLOB_PREFIX, blobIndexKey } from "../../blob/model";
import type { FileStorage } from "../repository";

export interface FinaliseArchiveDeps {
  storage: FileStorage;
  archives?: ArchiveCache;
  limits?: ContainerLimits;
}

export interface FinaliseArchiveInput {
  root: string;
  /** Where the original is: under `root`, or a blob outside it (ADR-017 §3). */
  key: string;
  filename: string;
  size: number;
  archiveFormat: ArchiveFormat | null;
}

export interface ArchiveFinalisation {
  container?: ContainerMeta;
  hosting?: SiteHosting;
}

export function containerIndexKey(root: string): string {
  return `${root}/_archive/container.v1`;
}

/** What to give up with the original when the row is not written. The index of a blob is not among it: other rows may read it, and it goes with the blob. */
export function writtenKeys(finalised: ArchiveFinalisation): string[] {
  const index = finalised.container && "index" in finalised.container ? finalised.container.index : undefined;
  return index && !index.startsWith(BLOB_PREFIX) ? [index] : [];
}

const QUIET_REFUSALS = new Set(["missing", "not-zip", "encoded-original"]);

export async function finaliseArchive(deps: FinaliseArchiveDeps, input: FinaliseArchiveInput): Promise<ArchiveFinalisation> {
  if (input.archiveFormat !== "zip") return {};
  const source: ArchiveSource = { key: input.key, size: input.size, filename: input.filename };

  // Written again for every upload of the same blob, with the same bytes, so
  // that no upload shows by its calls that the scope held the blob already.
  // For the same reason the shared cache is not asked: it may know the blob.
  const inBlob = input.key.startsWith(BLOB_PREFIX);
  const archives = (inBlob ? undefined : deps.archives) ?? createArchiveCache();
  const target = inBlob
    ? (rootPrefix: string) => blobIndexKey(input.key, rootPrefix)
    : containerIndexKey(input.root);
  const container = await recordContainer(deps, source, target);
  const indexed = container && "index" in container ? { ...source, index: container.index } : source;
  const hosting = await readHosting(deps.storage, archives, indexed);

  return { ...(container && { container }), ...(hosting && { hosting }) };
}

async function recordContainer(deps: FinaliseArchiveDeps, source: ArchiveSource, target: Parameters<typeof buildContainerIndex>[2]): Promise<ContainerMeta | undefined> {
  let outcome: ContainerOutcome;
  try {
    outcome = await buildContainerIndex(deps.storage, source, target, deps.limits);
  } catch (e) {
    console.error(`Container index build failed for ${source.key}:`, e);
    return undefined;
  }
  if (!outcome.ok) {
    if (!QUIET_REFUSALS.has(outcome.reason)) console.error(`Container index refused for ${source.key}: ${outcome.reason}`);
    return undefined;
  }
  const { directory, rootPrefix } = outcome;
  return "index" in outcome
    ? { index: outcome.index, directory, rootPrefix }
    : { skipped: outcome.skipped, directory, rootPrefix };
}

async function readHosting(storage: FileStorage, archives: ArchiveCache, source: ArchiveSource): Promise<SiteHosting | null> {
  try {
    return await readSiteHostingInPlace({ storage, archives }, source);
  } catch (e) {
    console.error(`Site hosting parse failed for ${source.key}:`, e);
    return null;
  }
}
