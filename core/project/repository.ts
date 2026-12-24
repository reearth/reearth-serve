import type { Project } from "./model";

export type ProjectListScope =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "created"; ownerId: string; memberOf: readonly string[] };

export type DeleteProjectResult = "deleted" | "has_assets";

export interface ProjectStore {
  save(project: Project): Promise<void>;
  find(id: string): Promise<Project | null>;
  list(scope: ProjectListScope): Promise<Project[]>;
  /**
   * Remove the project, its usage counter, and every compat bucket of it with
   * the bindings, upload sessions and credentials, all or nothing. A project
   * that still has an asset, expired or not, is left alone.
   */
  delete(id: string): Promise<DeleteProjectResult>;
}
