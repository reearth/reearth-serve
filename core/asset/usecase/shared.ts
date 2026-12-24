import type { ProjectStore } from "../../project/repository";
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

// Legacy (no-version) thumbnail layout — used when an asset has no version row
// (initial upload via POST /api/v1/assets that did not go through the versioned
// path). Once all assets carry versions this can go away.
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
  if (!projectId) return [ANONYMOUS_USAGE_SCOPE];
  const scopes = [`project:${projectId}`];
  const project = await projects.find(projectId);
  if (project?.workspaceId) scopes.push(`workspace:${project.workspaceId}`);
  return scopes;
}

export type Written = { applied(): Promise<boolean> };

/**
 * After a create write threw, delete the bytes it was to point at, unless the
 * write may have applied: one that failed other than by `HoldLost` and whose
 * row `written` finds, or cannot rule out, keeps its bytes. A leak is cheaper
 * than a live object without bytes.
 */
export async function dropUnwrittenBytes(storage: FileStorage, keys: string[], error: unknown, written?: Written): Promise<void> {
  if (written && !(error instanceof HoldLost) && (await written.applied().catch(() => true))) return;
  for (const key of keys) {
    try {
      await storage.delete(key);
    } catch (e) {
      console.error(`Failed to clean up ${key} after its metadata write failed:`, e);
    }
  }
}
