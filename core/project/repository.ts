import type { Project } from "./model";

export type ProjectListScope =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "created"; ownerId: string; memberOf: readonly string[] };

export interface ProjectStore {
  /** With `workspaceMustExist`, throws `WorkspaceGone` and writes nothing when the project's workspace has no row. */
  save(project: Project, options?: { workspaceMustExist?: boolean }): Promise<void>;
  find(id: string): Promise<Project | null>;
  list(scope: ProjectListScope): Promise<Project[]>;
  delete(id: string): Promise<void>;
}
