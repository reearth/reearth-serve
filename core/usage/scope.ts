/** The counters of ADR-004: one per project, one per workspace, one for every asset without a project. */
export type UsageScope =
  | { kind: "project"; id: string }
  | { kind: "workspace"; id: string }
  | { kind: "anonymous" };

export type UsageScopeKind = UsageScope["kind"];

export const projectUsageScope = (projectId: string): string => `project:${projectId}`;
export const workspaceUsageScope = (workspaceId: string): string => `workspace:${workspaceId}`;

export function parseUsageScope(scope: string): UsageScope | null {
  if (scope === "anonymous") return { kind: "anonymous" };
  const [, kind, id] = /^(project|workspace):(.+)$/s.exec(scope) ?? [];
  return kind ? { kind: kind as "project" | "workspace", id } : null;
}
