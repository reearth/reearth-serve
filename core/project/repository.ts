import type { Page } from "../page";
import type { Project } from "./model";

export type ProjectListScope =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "created"; ownerId: string; withoutWorkspace: boolean; memberOf: readonly string[] };

export type DeleteProjectResult = "deleted" | "has_assets";

export interface ProjectStore {
  /** With `workspaceMustExist`, throws `WorkspaceGone` and writes nothing when the project's workspace has no row. */
  save(project: Project, options?: { workspaceMustExist?: boolean }): Promise<void>;
  find(id: string): Promise<Project | null>;
  /** Those that exist, in any order. */
  findMany(ids: string[]): Promise<Project[]>;
  list(scope: ProjectListScope, page: Page): Promise<Project[]>;
  /**
   * Remove the project, its usage counter, and every compat bucket of it with
   * the bindings, upload sessions and credentials, all or nothing. A project
   * that still has an asset, expired or not, is left alone.
   */
  delete(id: string): Promise<DeleteProjectResult>;
}
