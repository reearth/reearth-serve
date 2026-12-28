import type { Member } from "../member/model";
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

export type DeleteWorkspaceResult = "deleted" | "not_found" | "changed" | "has_projects";

export interface WorkspaceAdmin {
  /** Store a new workspace and its first owner, all or nothing. */
  create(workspace: Required<Workspace>, ownerId: string): Promise<void>;
  /**
   * Remove the workspace, its members and its usage, all or nothing. `by` is the
   * membership of the caller. Nothing is removed when the workspace does not
   * exist, when the role of the caller is not the stored one (`changed`), or
   * while the workspace has a project.
   */
  delete(id: string, by: Member): Promise<DeleteWorkspaceResult>;
}
