import type { ProjectStore } from "../../project/repository";
import type { BlobContext } from "../../blob/usecase";
import { projectUsageScope, workspaceUsageScope } from "../../usage/scope";
import { HoldLost, type FileStorage, type Publishing } from "../repository";

export function generateId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export function assetRoot(id: string): string {
  return `assets/${id}`;
}

export function versionRoot(assetId: string, versionId: string): string {
  return `assets/${assetId}/v/${versionId}`;
}

/** Where the container index of a zip stored under `root` is. That of a blob is with the blob (`blobIndexKey`). */
export function containerIndexKey(root: string): string {
  return `${root}/_archive/container.v1`;
}

/** Version 0: the asset's first upload, stored under the asset's own prefix (ADR-005). */
export function isOriginal(version: { version: number }): boolean {
  return version.version === 0;
}

export function storageKey(id: string, filename: string): string {
  return `${assetRoot(id)}/${filename}`;
}

export function assetPrefix(id: string): string {
  return `assets/${id}/`;
}

export function versionPrefix(assetId: string, versionId: string): string {
  return `assets/${assetId}/v/${versionId}/`;
}

export function versionStorageKey(assetId: string, versionId: string, filename: string): string {
  return `${versionRoot(assetId, versionId)}/${filename}`;
}

export function versionFilesPrefix(assetId: string, versionId: string): string {
  return `assets/${assetId}/v/${versionId}/files/`;
}

export function versionArchivePrefix(assetId: string, versionId: string): string {
  return `assets/${assetId}/v/${versionId}/_archive/`;
}

export function versionThumbsPrefix(assetId: string, versionId: string): string {
  return `assets/${assetId}/v/${versionId}/_thumbs/`;
}

export function versionThumbKey(assetId: string, versionId: string, filename: string): string {
  return `assets/${assetId}/v/${versionId}/_thumbs/${filename}`;
}

// Thumbnails of the original upload.
export function legacyThumbsPrefix(assetId: string): string {
  return `assets/${assetId}/_thumbs/`;
}

export function legacyThumbKey(assetId: string, filename: string): string {
  return `assets/${assetId}/_thumbs/${filename}`;
}

/** The one storage-usage scope every asset without a project counts under (ADR-004). */
export const ANONYMOUS_USAGE_SCOPE = "anonymous";

export async function usageScopesFor(
  projects: Pick<ProjectStore, "find">,
  projectId: string | null | undefined,
): Promise<string[]> {
  if (!projectId) return usageScopes(null);
  return usageScopes(await projects.find(projectId) ?? { id: projectId });
}

/**
 * Storage-usage counter scopes for an asset of `project`: the project itself
 * and, when it belongs to one, its workspace. Session-scoped (demo) assets all
 * count under the one `anonymous` scope. The write takes them, so the counters
 * change in the same atomic batch as the asset or version row (ADR-012 §3).
 */
export function usageScopes(project: { id: string; workspaceId?: string | null } | null): string[] {
  if (!project) return [ANONYMOUS_USAGE_SCOPE];
  return [projectUsageScope(project.id), ...(project.workspaceId ? [workspaceUsageScope(project.workspaceId)] : [])];
}

export type Written = { applied(): Promise<boolean> };

/**
 * How an upload finds out, after its row write threw, whether the row is there
 * all the same. Exactly one, and there is no default: without an answer the
 * bytes of a live row could be deleted.
 *
 * - `blob`: the ledger and the blob scope (ADR-017 §3, §5), with or without a
 *   scope to share in. The ledger decides and nothing is deleted inline.
 * - `publish`, `written`: for a caller that guards its writes itself. The bytes
 *   go to the classic key with no reservation, and a lookup decides.
 */
export type RowCheck<Row> =
  | { blob: BlobContext; publish?: undefined; written?: undefined }
  | { publish: Publishing<Row>; blob?: undefined; written?: undefined }
  | { written: Written; blob?: undefined; publish?: undefined };

/**
 * After a create write threw, delete the bytes it was to point at, unless the
 * write may have applied: one that failed other than by `HoldLost` and whose
 * row `written` finds, or cannot rule out, keeps its bytes. A leak is cheaper
 * than a live object without bytes.
 *
 * A row that is not found may still arrive if the write is on its way. Only
 * the ledger rules that out (`abandonUpload`).
 */
export async function dropUnwrittenBytes(storage: FileStorage, keys: string[], error: unknown, written: Written): Promise<void> {
  if (!(error instanceof HoldLost) && (await written.applied().catch(() => true))) return;
  for (const key of keys) {
    try {
      await storage.delete(key);
    } catch (e) {
      console.error(`Failed to clean up ${key} after its metadata write failed:`, e);
    }
  }
}
