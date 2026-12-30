import type { Command } from "commander";
import { PATHS } from "../shared/paths";
import { hostState } from "./host";
import type { SiteHost, StorageUsage } from "../shared/api";
import { ApiError, CliError, apiGet, apiList, apiPost, apiDelete, formatStorageUsage, output } from "./helpers";
import { loadConfig, saveConfig } from "./config";

interface Project {
  id: string;
  name: string;
  ownerId: string;
  createdAt: number;
  updatedAt: number;
  storageUsage?: StorageUsage | null;
}

export function formatProject(p: Project): string {
  const lines = [
    `ID:      ${p.id}`,
    `Name:    ${p.name}`,
    `Owner:   ${p.ownerId}`,
    `Created: ${new Date(p.createdAt).toISOString()}`,
    `Updated: ${new Date(p.updatedAt).toISOString()}`,
  ];
  if (p.storageUsage !== undefined) lines.push(`Storage: ${formatStorageUsage(p.storageUsage)}`);
  return lines.join("\n");
}

export function registerProjectCommands(
  program: Command,
  projectCmd: Command,
): void {
  projectCmd
    .command("list")
    .description("List your projects")
    .action(async () => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      const projects = await apiList(opts.endpoint, PATHS.projects, "project", (p: Project) => p.id);
      if (opts.json) {
        output({ projects }, true);
      } else {
        if (projects.length === 0) {
          console.log("No projects. Create one with: reearth-serve project create <name>");
          return;
        }
        const config = loadConfig();
        for (const p of projects) {
          const marker = p.id === config.defaultProject ? " (default)" : "";
          console.log(`${p.id}  ${p.name}${marker}`);
        }
      }
    });

  projectCmd
    .command("hosts")
    .description("List the project's site hosts")
    .argument("<id>", "Project ID")
    .option("--released", "Show released names the project still holds")
    .action(async (id: string, { released }: { released?: boolean }) => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      const path = PATHS.projectHosts(id) + (released ? "?released=true" : "");
      const data = await apiGet<{ hosts: SiteHost[] }>(opts.endpoint, path);
      if (released && data.hosts.some((h) => h.releasedAt == null)) {
        throw new Error("This server returned active hosts. Upgrade the server to list released names.");
      }
      if (opts.json) return output(data, true);
      if (!data.hosts.length) console.log("No site hosts");
      for (const h of data.hosts) {
        const value = h.releasedAt == null ? h.url : new Date(h.releasedAt).toISOString();
        console.log(`${h.hostname}  ${hostState(h)}  ${value}`);
      }
    });

  projectCmd
    .command("show")
    .description("Show project details")
    .argument("[id]", "Project ID (defaults to current project)")
    .action(async (id?: string) => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      const projectId = id ?? loadConfig().defaultProject;
      if (!projectId) {
        throw new Error("No project specified. Pass an ID or run: reearth-serve project use <id>");
      }
      const data = await apiGet<{ project: Project }>(opts.endpoint, PATHS.project(projectId));
      if (opts.json) {
        output(data, true);
      } else {
        console.log(formatProject(data.project));
      }
    });

  projectCmd
    .command("create")
    .description("Create a new project")
    .argument("<name>", "Project name")
    .option("--workspace <id>", "Workspace to create it in (defaults to the current workspace)")
    .action(async (name: string, cmdOpts: { workspace?: string }) => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      const workspaceId = cmdOpts.workspace || loadConfig().defaultWorkspace;
      // Only a server with an external directory refuses a project without a workspace.
      const data = await apiPost<{ project: Project }>(opts.endpoint, PATHS.projects, { name, workspaceId })
        .catch((e: unknown) => {
          if (e instanceof ApiError && (e.code === "workspace_required" || (e.status === 400 && e.refusal?.detail === "workspaceId is required"))) {
            throw new CliError("This server needs a workspace for a new project. Pass --workspace <id> or run: reearth-serve workspace use <id>", e.fields);
          }
          throw e;
        });
      if (opts.json) {
        output(data, true);
      } else {
        console.log(formatProject(data.project));
      }
    });

  projectCmd
    .command("delete")
    .description("Delete a project")
    .argument("<id>", "Project ID")
    .action(async (id: string) => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      await apiDelete(opts.endpoint, PATHS.project(id));
      if (opts.json) {
        output({ ok: true }, true);
      } else {
        console.log(`Deleted: ${id}`);
      }
    });

  projectCmd
    .command("use")
    .description("Set default project")
    .argument("<id>", "Project ID")
    .action(async (id: string) => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      // Verify project exists
      const data = await apiGet<{ project: Project }>(opts.endpoint, PATHS.project(id));
      const config = loadConfig();
      config.defaultProject = id;
      saveConfig(config);
      if (opts.json) {
        output({ defaultProject: id }, true);
      } else {
        console.log(`Default project set: ${data.project.name} (${id})`);
      }
    });
}
