import { CloudContainerLauncher } from "../container/cloud-launcher";
import type { LauncherSetup } from "../container/launcher";
import { extractorMemoryMiB, maxRunning, thumbnailTimeoutSeconds, type Env } from "../container/limits";
import type { CredentialSource } from "../s3/config";
import { EcsRuns, type EcsConfig } from "./ecs";

/** Reads the settings of `CONTAINER_LAUNCHER=ecs`. */
export function setUpEcsLauncher(env: Env, credentials: CredentialSource): LauncherSetup {
  const config = parseEcsConfig(env);
  const settings = {
    extractorMemoryMiB: extractorMemoryMiB(env),
    maxRunning: maxRunning(env),
    thumbnailTimeoutSeconds: config.taskDefinitions.thumbnail ? thumbnailTimeoutSeconds(env) : null,
  };
  return { kind: "ecs", create: (parts) => new CloudContainerLauncher({ ...parts, ...settings, service: new EcsRuns(config, credentials) }) };
}

export function parseEcsConfig(env: Env): EcsConfig {
  const required = ["AWS_REGION", "ECS_CLUSTER", "ECS_SUBNETS", "ECS_SECURITY_GROUPS", "ECS_EXTRACTOR_TASK_DEFINITION"];
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`CONTAINER_LAUNCHER=ecs also needs ${missing.join(" and ")}`);
  const extract = matching(env, "ECS_EXTRACTOR_TASK_DEFINITION", /^[\w-]{1,255}$/, "the name of a task definition, without a revision");
  const thumbnail = env.ECS_THUMBNAIL_TASK_DEFINITION && matching(env, "ECS_THUMBNAIL_TASK_DEFINITION", /^[\w-]{1,255}$/, "the name of a task definition, without a revision");
  return {
    region: matching(env, "AWS_REGION", /^[a-z]{2}(-[a-z]+)+-\d$/, "the name of a region"),
    cluster: matching(env, "ECS_CLUSTER", /^[\w:/-]{1,255}$/, "the name or ARN of a cluster"),
    subnets: matching(env, "ECS_SUBNETS", /^subnet-[0-9a-f]+(,subnet-[0-9a-f]+)*$/, "subnet IDs with commas between them").split(","),
    securityGroups: matching(env, "ECS_SECURITY_GROUPS", /^sg-[0-9a-f]+(,sg-[0-9a-f]+)*$/, "security group IDs with commas between them").split(","),
    taskDefinitions: { extract, ...(thumbnail && { thumbnail }) },
  };
}

function matching(env: Env, name: string, pattern: RegExp, rule: string): string {
  const value = env[name] ?? "";
  if (!pattern.test(value)) throw new Error(`${name} must be ${rule}`);
  return value;
}
