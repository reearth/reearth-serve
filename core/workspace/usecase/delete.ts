import type { DeleteWorkspaceResult, WorkspaceAdmin } from "../repository";

export async function deleteWorkspace(workspaces: WorkspaceAdmin, id: string): Promise<DeleteWorkspaceResult | "not_found"> {
  return (await workspaces.find(id)) ? workspaces.delete(id) : "not_found";
}
