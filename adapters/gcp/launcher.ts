import { CloudContainerLauncher } from "../container/cloud-launcher";
import type { LauncherSetup } from "../container/launcher";
import { extractorMemoryMiB, maxRunning, thumbnailTimeoutSeconds, type Env } from "../container/limits";
import { CloudRunRuns, type CloudRunJobs } from "./cloud-run";
import { serviceAccountToken } from "./token";

/** Reads the settings of `CONTAINER_LAUNCHER=cloud-run`. */
export function setUpCloudRunLauncher(env: Env): LauncherSetup {
  const jobs = parseCloudRunJobs(env);
  const settings = {
    extractorMemoryMiB: extractorMemoryMiB(env),
    maxRunning: maxRunning(env),
    thumbnailTimeoutSeconds: jobs.thumbnail ? thumbnailTimeoutSeconds(env) : null,
  };
  return { kind: "cloud-run", onePort: true, create: (parts) => new CloudContainerLauncher({ ...parts, ...settings, service: new CloudRunRuns(jobs, serviceAccountToken()) }) };
}

export function parseCloudRunJobs(env: Env): CloudRunJobs {
  if (!env.CLOUD_RUN_EXTRACTOR_JOB) throw new Error("CONTAINER_LAUNCHER=cloud-run also needs CLOUD_RUN_EXTRACTOR_JOB");
  const thumbnail = env.CLOUD_RUN_THUMBNAIL_JOB && jobName(env, "CLOUD_RUN_THUMBNAIL_JOB");
  return { extract: jobName(env, "CLOUD_RUN_EXTRACTOR_JOB"), ...(thumbnail && { thumbnail }) };
}

function jobName(env: Env, name: string): string {
  const value = env[name] ?? "";
  if (!/^projects\/(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]+\/locations\/[a-z0-9-]+\/jobs\/[a-z0-9-]+$/.test(value)) {
    throw new Error(`${name} must be projects/{project}/locations/{region}/jobs/{job}`);
  }
  return value;
}
