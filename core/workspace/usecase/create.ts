import type { Workspace } from "../../../shared/api";
import type { WorkspaceAdmin } from "../repository";

export async function createWorkspace(
  workspaces: WorkspaceAdmin,
  name: string,
  ownerId: string,
): Promise<Workspace> {
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const now = Date.now();
  const workspace = { id, name, createdAt: now, updatedAt: now };
  await workspaces.create(workspace, ownerId);
  return workspace;
}
