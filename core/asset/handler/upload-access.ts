/** Who may complete an upload session, and therefore cancel it. */
import type { Context } from "hono";
import type { AppEnv } from "../../types";
import type { Project } from "../../project/model";
import type { AssetMetadata, UploadSession } from "../model";
import { endUpload, getAssetMetadata, openUpload, type VersionUploadSession } from "../usecase";
import { accessCtx, authorizeAsset, authorizeProject } from "../../auth/access";
import { denyAnonymousUpload } from "./shared";

const end = (c: Context<AppEnv>, session: UploadSession) => endUpload({
  sessions: c.get("uploadSessions"), blobRefs: c.get("blobRefs"), storage: c.get("storage"), presignedUrls: c.get("presignedUrls"),
}, openUpload(session));

/**
 * What a session that creates an asset uploads to, or null for a caller who may
 * not complete it. Permission is decided again, because the caller may have
 * lost it since the session began. A session whose project is gone is ended.
 */
export async function authorizeAssetUpload(c: Context<AppEnv>, session: UploadSession): Promise<{ project: Project | null } | null> {
  if (session.sessionId && session.sessionId !== c.get("sessionId")) return null;
  if (!session.projectId) return denyAnonymousUpload(c) ? null : { project: null };
  const access = await authorizeProject(accessCtx(c), session.projectId, "create_asset");
  if (access.ok) return { project: access.value };
  if (!(await c.get("projects").find(session.projectId))) await end(c, session);
  return null;
}

/** The same for a session that adds a version, on the asset as it is now: it may have been moved, deleted or closed to the caller. */
export async function authorizeVersionUpload(
  c: Context<AppEnv>, session: VersionUploadSession,
): Promise<{ asset: AssetMetadata; project: Project | null } | null> {
  if (denyAnonymousUpload(c)) return null;
  const asset = await getAssetMetadata(c.get("metadata"), session.assetId);
  if (!asset) {
    await end(c, session);
    return null;
  }
  const access = await authorizeAsset(accessCtx(c), asset, "create_asset");
  return access.ok ? { asset, project: access.project } : null;
}
