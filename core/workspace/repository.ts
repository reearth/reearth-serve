import type { Workspace } from "./model";

export interface WorkspaceStore {
  find(id: string): Promise<Workspace | null>;
  /** The ones of `ids` that exist, in no given order. */
  findMany(ids: string[]): Promise<Workspace[]>;
}

/** The workspace of the project being created does not exist: nothing was written. */
export class WorkspaceGone extends Error {
  constructor() {
    super("the project's workspace no longer exists");
  }
}

export type DeleteWorkspaceResult = "deleted" | "has_projects";

export interface WorkspaceAdmin {
  find(id: string): Promise<Workspace | null>;
  /** Store a new workspace and its first owner, all or nothing. */
  create(workspace: Required<Workspace>, ownerId: string): Promise<void>;
  /** Remove the workspace and its members, all or nothing. A workspace that still has a project is left alone. */
  delete(id: string): Promise<DeleteWorkspaceResult>;
}
