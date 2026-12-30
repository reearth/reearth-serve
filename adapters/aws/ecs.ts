import { AwsV4Signer } from "aws4fetch";
import { z } from "zod";
import { callForJson } from "../container/cloud-api";
import type { ActiveRun, RunKind, RunService } from "../container/cloud-launcher";
import type { RunEnvironment } from "../container/run-env";
import type { CredentialSource } from "../s3/config";

/** The name of the only container in the task definitions. */
const CONTAINER = "job";
/** ECS refuses longer overrides. */
const MAX_OVERRIDE_LENGTH = 8192;
const VISIBLE_AFTER_MS = 60 * 1000;

export type EcsConfig = {
  region: string;
  cluster: string;
  subnets: string[];
  securityGroups: string[];
  /** Families, so that a run uses the newest revision. */
  taskDefinitions: Record<"extract", string> & Partial<Record<"thumbnail", string>>;
};

const listSchema = z.object({ taskArns: z.array(z.string()), nextToken: z.string().nullish() });
const tasksSchema = z.object({
  tasks: z.array(z.object({
    taskArn: z.string(),
    startedBy: z.string().nullish(),
    lastStatus: z.string(),
    /** Unix seconds. */
    createdAt: z.number().nullish(),
    containers: z.array(z.object({ name: z.string().nullish(), exitCode: z.number().nullish() })).nullish(),
  })),
  failures: z.array(z.object({ reason: z.string().nullish() })).nullish(),
});
const errorSchema = z.object({ __type: z.string() });

/** Runs on ECS with Fargate, through the few calls that takes. */
export class EcsRuns implements RunService {
  readonly #config: EcsConfig;
  readonly #credentials: CredentialSource;
  readonly #endpoint: string;
  /** Runs that somebody waits for, and when ECS has to know them. In Unix milliseconds. */
  readonly #knownFrom = new Map<string, number>();

  constructor(config: EcsConfig, credentials: CredentialSource, endpoint = `https://ecs.${config.region}.amazonaws.com`) {
    this.#config = config;
    this.#credentials = credentials;
    this.#endpoint = endpoint;
  }

  async active(kind: RunKind): Promise<ActiveRun[]> {
    const { cluster } = this.#config;
    const runs: ActiveRun[] = [];
    let nextToken: string | undefined;
    do {
      const page = listSchema.parse(await this.#call("ListTasks", { cluster, family: this.#family(kind), desiredStatus: "RUNNING", nextToken }));
      nextToken = page.nextToken ?? undefined;
      if (page.taskArns.length === 0) continue;
      const { tasks } = tasksSchema.parse(await this.#call("DescribeTasks", { cluster, tasks: page.taskArns }));
      for (const { taskArn, startedBy, lastStatus, createdAt } of tasks) {
        if (lastStatus !== "STOPPED") runs.push({ id: taskArn, subject: startedBy ?? "", createdAt: (createdAt ?? 0) * 1000 });
      }
    } while (nextToken);
    return runs;
  }

  async start(kind: RunKind, subject: string, env: RunEnvironment): Promise<string> {
    const { cluster, subnets, securityGroups } = this.#config;
    const overrides = {
      containerOverrides: [{ name: CONTAINER, environment: Object.entries(env).map(([name, value]) => ({ name, value })) }],
    };
    if (JSON.stringify(overrides).length > MAX_OVERRIDE_LENGTH) throw new Error("the names of this file are too long for an ECS task");
    const { tasks, failures } = tasksSchema.parse(await this.#call("RunTask", {
      cluster,
      taskDefinition: this.#family(kind),
      launchType: "FARGATE",
      count: 1,
      startedBy: subject,
      networkConfiguration: { awsvpcConfiguration: { subnets, securityGroups, assignPublicIp: "DISABLED" } },
      overrides,
    }));
    if (tasks.length !== 1) throw new Error(`ECS started no task: ${failures?.map(({ reason }) => reason).join(", ") || "no reason given"}`);
    if (kind === "thumbnail") {
      const now = Date.now();
      for (const [id, knownFrom] of this.#knownFrom) if (knownFrom <= now) this.#knownFrom.delete(id);
      this.#knownFrom.set(tasks[0].taskArn, now + VISIBLE_AFTER_MS);
    }
    return tasks[0].taskArn;
  }

  async exitStatus(id: string): Promise<number | null> {
    const { tasks } = tasksSchema.parse(await this.#call("DescribeTasks", { cluster: this.#config.cluster, tasks: [id] }));
    if (tasks.length !== 1) {
      // ECS may take a moment to know a task that it has just started.
      if (Date.now() < (this.#knownFrom.get(id) ?? 0)) return null;
      throw new Error("ECS no longer knows the task");
    }
    this.#knownFrom.delete(id);
    if (tasks[0].lastStatus !== "STOPPED") return null;
    // A task that never ran its container has no exit code.
    return tasks[0].containers?.find(({ name }) => name === CONTAINER)?.exitCode ?? -1;
  }

  async stop(id: string): Promise<void> {
    const { cluster } = this.#config;
    try {
      await this.#call("StopTask", { cluster, task: id, reason: "it took too long" });
    } catch (e) {
      const { tasks } = tasksSchema.parse(await this.#call("DescribeTasks", { cluster, tasks: [id] }));
      if (tasks.some(({ lastStatus }) => lastStatus !== "STOPPED")) throw e;
    }
  }

  #family(kind: RunKind): string {
    const family = this.#config.taskDefinitions[kind];
    if (!family) throw new Error(`no task definition for ${kind} is configured`);
    return family;
  }

  async #call(action: string, input: object): Promise<unknown> {
    const { accessKeyId, secretAccessKey, sessionToken } = await this.#credentials();
    const signer = new AwsV4Signer({
      method: "POST",
      url: `${this.#endpoint}/`,
      headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": `AmazonEC2ContainerServiceV20141113.${action}` },
      body: JSON.stringify(input),
      accessKeyId,
      secretAccessKey: secretAccessKey.reveal(),
      sessionToken: sessionToken?.reveal(),
      service: "ecs",
      region: this.#config.region,
    });
    const { url, method, headers, body } = await signer.sign();
    return callForJson(`ecs:${action}`, new Request(url, { method, headers, body }), (answer) => errorSchema.safeParse(answer).data?.__type.split("#").at(-1));
  }
}
