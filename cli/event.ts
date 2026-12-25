import type { Command } from "commander";
import type { EventListResponse } from "../shared/events";
import { PATHS } from "../shared/paths";
import { apiGet, output } from "./helpers";
import { requireProject } from "./project-option";

export type EventItem = EventListResponse["events"][number];

/** Undefined values are left out. */
export function eventsPath(projectId: string, query: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) params.set(name, value);
  }
  return `${PATHS.project(encodeURIComponent(projectId))}/events?${params}`;
}

export function formatEvent({ id, type, timestamp, actor, data }: EventItem): string {
  const who = actor.userId ?? actor.id;
  return `${timestamp}  ${type}  ${id}  ${who ? `${actor.type}:${who}` : actor.type}  ${JSON.stringify(data)}`;
}

type ListOptions = {
  project?: string; type?: string; asset?: string; after?: string; before?: string; order?: string; limit?: string; cursor?: string;
};

export function registerEventCommands(program: Command, event: Command): void {
  event
    .command("list")
    .description("List events of a project, newest first")
    .option("--project <id>", "Project ID (defaults to current project)")
    .option("--type <type>", "An event type, or a prefix such as \"asset.version.*\"")
    .option("--asset <id>", "Only events of this asset")
    .option("--after <time>", "From this time on, e.g. 2026-12-01T00:00:00Z")
    .option("--before <time>", "Before this time")
    .option("--order <order>", "desc (newest first) or asc")
    .option("--limit <n>", "Page size, at most 200")
    .option("--cursor <cursor>", "Go on from the page before")
    .action(async ({ project, asset, ...query }: ListOptions) => {
      const { endpoint, json } = program.opts<{ endpoint: string; json: boolean }>();
      const page = await apiGet<EventListResponse>(endpoint, eventsPath(requireProject(project), { assetId: asset, ...query }));
      if (json) return output(page, true);
      if (page.events.length === 0) console.log("No events.");
      for (const item of page.events) console.log(formatEvent(item));
      if (page.cursor) console.log(`\nMore: --cursor ${page.cursor}`);
    });
}
