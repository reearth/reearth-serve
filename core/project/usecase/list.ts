import { encodeCursor, type Page } from "../../page";
import type { ProjectListScope, ProjectStore } from "../repository";

export async function listProjects(store: ProjectStore, scope: ProjectListScope, { limit, cursor }: Page) {
  const projects = await store.list(scope, { limit: limit + 1, cursor });
  if (projects.length <= limit) return { projects };
  const last = projects[limit - 1];
  return { projects: projects.slice(0, limit), cursor: encodeCursor({ position: last.createdAt, id: last.id }) };
}
