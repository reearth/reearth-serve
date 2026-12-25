import { z } from "zod";
import { callForJson, CloudApiError } from "../container/cloud-api";
import type { ActiveRun, RunKind, RunService } from "../container/cloud-launcher";
import type { RunEnvironment } from "../container/run-env";

const API = "https://run.googleapis.com";
/** Names the run for `active`, because an execution cannot be given a label. */
const SUBJECT = "RUN_SUBJECT";
/** No run lives longer, so older pages of the list hold only runs that ended. */
const MAX_AGE_MS = 26 * 60 * 60 * 1000;

/** Full names: `projects/{project}/locations/{region}/jobs/{job}`. */
export type CloudRunJobs = Record<"extract", string> & Partial<Record<"thumbnail", string>>;

const executionSchema = z.object({
  name: z.string(),
  createTime: z.iso.datetime(),
  completionTime: z.string().nullish(),
  succeededCount: z.number().nullish(),
  template: z.object({ containers: z.array(z.object({ env: z.array(z.object({ name: z.string(), value: z.string().nullish() })).nullish() })) }).nullish(),
});
const listSchema = z.object({ executions: z.array(executionSchema).nullish(), nextPageToken: z.string().nullish() });
const operationSchema = z.object({ metadata: z.object({ name: z.string() }) });
const errorSchema = z.object({ error: z.object({ status: z.string() }) });

/** Runs as executions of Cloud Run jobs, through the few calls that takes. */
export class CloudRunRuns implements RunService {
  readonly #jobs: CloudRunJobs;
  readonly #token: () => Promise<string>;
  readonly #api: string;

  constructor(jobs: CloudRunJobs, token: () => Promise<string>, api = API) {
    this.#jobs = jobs;
    this.#token = token;
    this.#api = api;
  }

  async active(kind: RunKind): Promise<ActiveRun[]> {
    const runs: ActiveRun[] = [];
    let pageToken = "";
    for (;;) {
      const query = new URLSearchParams({ pageSize: "100", ...(pageToken && { pageToken }) });
      const { executions, nextPageToken } = listSchema.parse(await this.#call("listing executions", "GET", `${this.#job(kind)}/executions?${query}`));
      const page = executions ?? [];
      for (const { name, createTime, completionTime, template } of page) {
        if (completionTime) continue;
        const subject = template?.containers[0]?.env?.find((variable) => variable.name === SUBJECT)?.value ?? "";
        runs.push({ id: name, subject, createdAt: Date.parse(createTime) });
      }
      // The newest come first.
      const oldest = page.at(-1);
      if (!nextPageToken || (oldest && Date.now() - Date.parse(oldest.createTime) > MAX_AGE_MS)) return runs;
      pageToken = nextPageToken;
    }
  }

  async start(kind: RunKind, subject: string, env: RunEnvironment): Promise<string> {
    const variables = Object.entries({ ...env, [SUBJECT]: subject }).map(([name, value]) => ({ name, value }));
    const operation = operationSchema.parse(await this.#call("starting an execution", "POST", `${this.#job(kind)}:run`, {
      overrides: { containerOverrides: [{ env: variables }], taskCount: 1 },
    }));
    return operation.metadata.name;
  }

  async exitStatus(id: string): Promise<number | null> {
    const { completionTime, succeededCount } = executionSchema.parse(await this.#call("reading an execution", "GET", id));
    if (!completionTime) return null;
    // An execution counts results and does not tell the status itself, so an
    // image the container refuses is tried again like after any other failure.
    return succeededCount ? 0 : 1;
  }

  async stop(id: string): Promise<void> {
    try {
      await this.#call("cancelling an execution", "POST", `${id}:cancel`, {});
    } catch (e) {
      const status = await this.exitStatus(id).catch((reason: unknown) => {
        if (reason instanceof CloudApiError && reason.status === 404) return "gone";
        throw reason;
      });
      if (status === null) throw e;
    }
  }

  #job(kind: RunKind): string {
    const job = this.#jobs[kind];
    if (!job) throw new Error(`no job for ${kind} is configured`);
    return job;
  }

  async #call(operation: string, method: string, path: string, input?: object): Promise<unknown> {
    const request = new Request(`${this.#api}/v2/${path}`, {
      method,
      headers: { Authorization: `Bearer ${await this.#token()}`, ...(input && { "Content-Type": "application/json" }) },
      body: input && JSON.stringify(input),
    });
    return callForJson(`Cloud Run: ${operation}`, request, (answer) => errorSchema.safeParse(answer).data?.error.status);
  }
}
