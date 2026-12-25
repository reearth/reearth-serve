import { THUMBNAIL_GRANT_SECONDS } from "../../core/container/grant";

export type Env = Record<string, string | undefined>;

const KNOWN = [
  "CONTAINER_LAUNCHER", "CONTAINER_CALLBACK_URL", "CONTAINER_NETWORK", "CONTAINER_MAX_RUNNING",
  "CONTAINER_EXTRACTOR_IMAGE", "CONTAINER_EXTRACTOR_MEMORY_MB", "CONTAINER_EXTRACTOR_CPUS",
  "CONTAINER_THUMBNAIL_IMAGE", "CONTAINER_THUMBNAIL_MEMORY_MB", "CONTAINER_THUMBNAIL_CPUS", "CONTAINER_THUMBNAIL_TIMEOUT_SECONDS",
];
/**
 * Set by Azure Container Apps, by Distrobox, and by Kubernetes for a service
 * whose name starts with "container".
 */
const OF_THE_PLATFORM = /^CONTAINER_(APP_.*|ID|(.*_)?(SERVICE_HOST|SERVICE_PORT(_.*)?|PORT(_\d+_.*)?))$/;

/** A misspelled limit would quietly mean its default. */
export function refuseUnknownContainerSettings(env: Env): void {
  const unknown = Object.keys(env).filter((name) => name.startsWith("CONTAINER_") && env[name] && !KNOWN.includes(name) && !OF_THE_PLATFORM.test(name));
  if (unknown.length > 0) throw new Error(`unknown container setting: ${unknown.join(", ")}`);
}

/**
 * `CONTAINER_MAX_RUNNING`: how many containers of one kind may run at once. Each
 * kind has places of its own, because extractions can hold theirs for hours.
 */
export function maxRunning(env: Env): number {
  return number(env, "CONTAINER_MAX_RUNNING", { fallback: 4, min: 1, max: 1000 });
}

/** `CONTAINER_THUMBNAIL_TIMEOUT_SECONDS`, below the life of the run's grant. */
export function thumbnailTimeoutSeconds(env: Env): number {
  return number(env, "CONTAINER_THUMBNAIL_TIMEOUT_SECONDS", { fallback: 300, min: 10, max: THUMBNAIL_GRANT_SECONDS / 2 });
}

/** `CONTAINER_EXTRACTOR_MEMORY_MB`, where the platform fixes the size of a container and the setting has to repeat it. */
export function extractorMemoryMiB(env: Env): number {
  return number(env, "CONTAINER_EXTRACTOR_MEMORY_MB", { fallback: 2048, min: 512, max: 122_880 });
}

export function number(env: Env, name: string, rules: { fallback: number; min: number; max: number; fraction?: boolean }): number {
  const text = env[name];
  if (!text) return rules.fallback;
  const value = Number(text);
  if (!(rules.fraction ? /^\d+(\.\d+)?$/ : /^\d+$/).test(text) || value < rules.min || value > rules.max) {
    throw new Error(`${name} must be a ${rules.fraction ? "" : "whole "}number from ${rules.min} to ${rules.max}`);
  }
  return value;
}
