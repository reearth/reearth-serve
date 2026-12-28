import type { Command } from "commander";
import { PATHS } from "../shared/paths";
import type { StorageUsage } from "../shared/api";
import { ApiError, CliError, apiGet, apiPost, apiDelete, formatStorageUsage, output } from "./helpers";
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
      const projects: Project[] = [];
      const seenIds = new Set<string>();
      let path = PATHS.projects;
      for (;;) {
        const page = await apiGet<{ projects: Project[]; cursor?: string }>(opts.endpoint, path);
        for (const project of page.projects) {
          if (seenIds.has(project.id)) throw new Error("The server listed a project twice. Try again.");
          seenIds.add(project.id);
          projects.push(project);
        }
        if (page.cursor === undefined) break;
        if (page.projects.length === 0) throw new Error("The server returned an empty page with a cursor. Try again.");
        path = PATHS.projects + "?" + new URLSearchParams({ cursor: page.cursor });
      }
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
