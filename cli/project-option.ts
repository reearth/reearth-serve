import { loadConfig } from "./config";

/** `--project`, or the project chosen with `project use`. */
export function requireProject(option: string | undefined): string {
  const id = option ?? loadConfig().defaultProject;
  if (!id) throw new Error("No project specified. Pass --project <id> or run: reearth-serve project use <id>");
  return id;
}
