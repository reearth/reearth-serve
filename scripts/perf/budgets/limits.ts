/** Limits that `--check` compares with a figure of the run itself. Nothing of them is recorded in `counts/`. */
import type { RequestType } from "./budgets";

/**
 * The most rows the database may read for a request. The check has some 2,000 assets, and a scan of them is over every limit here.
 * A scan of its 200 versions or 100 events is over the limits up to 45, but not over that of a list of the API. Of projects and
 * members it has about 35, so the limits of their lists are close to what they read.
 */
const ROWS = {
  "health": 0,
  "file": 20, "file-not-modified": 20, "file-restricted": 20,
  "zip-entry": 20, "zip-entry-first": 20,
  "refused": 20, "refused-entry": 20,
  "api-one": 30, "api-list": 300, "file-list": 20,
  "upload": 40, "upload-new-session": 40, "upload-start": 20, "upload-start-new-session": 20, "upload-complete": 40,
  "change": 45, "scheduled": 100,
} satisfies Record<RequestType, number>;

/** Requests that read more than the others of their type. */
export const ROWS_OF_CASE: Record<string, number> = {
  // Five for each workspace.
  "GET me, 30 workspaces": 200,
  "list projects": 30,
  "list projects, 30 workspaces": 140,
  "list assets, workspace of many": 225,
  // Merges the newest assets of each project, so the rows depend on how the projects' assets interleave.
  "list assets, all visible": 400,
  "list assets, visible from 30 workspaces": 400,
  // Reads every asset of the session twice. A fix brings this to the limit of its type.
  "list assets, session of many": 2_100,
  "scheduled run, 1,000 expired": 4_500,
};

export const rowsAllowed = (name: string, type: RequestType) => ROWS_OF_CASE[name] ?? ROWS[type];

/** What `wrangler deploy` reports as "Total Upload", which is what Cloudflare limits: 5,021 KiB when this was set, plus 10 percent. */
export const WORKER_KIB = 5_520;

/**
 * The most processor time of the Worker, as a multiple of the fixed work in `work.ts`, by the name of the case. Each limit is
 * about 1.4 times the ratio measured when it was set, and a request fails only when three measurements are over it. So twice the
 * whole work fails, and a part that grows the request by less than about 40 percent does not. When a change makes a request
 * cheaper, lower its limit.
 */
export const CPU: Record<string, { limit: number; repeats: number }> = {
  // Building the list twice gives 2.65 or more.
  "file list, zip of many, cold": { limit: 2.4, repeats: 10 },
  // Hashing the bytes twice adds only 5 percent, so that passes.
  "upload 8 MiB, project": { limit: 9, repeats: 3 },
};
