import { isIP } from "node:net";
import { THUMBNAIL_GRANT_SECONDS } from "../../core/container/grant";

export type DockerHost = { socketPath: string } | { host: string; port: number };

export type RunLimits = { image: string; memoryMiB: number; cpus: number };

export type DockerLauncherConfig = {
  kind: "docker";
  host: DockerHost;
  network: string;
  extractor: RunLimits;
  /** Null leaves thumbnails to the server itself. */
  thumbnail: (RunLimits & { timeoutSeconds: number }) | null;
  maxRunning: number;
};

type Env = Record<string, string | undefined>;

const DEFAULT_HOST = "unix:///var/run/docker.sock";
/** `CONTAINER_NETWORK` values that are a mode of Docker, or a network shared by default. */
const FORBIDDEN_NETWORKS = new Set(["bridge", "default", "host", "none", "nat", "ingress"]);

/** Reads the settings of `CONTAINER_LAUNCHER=docker`. */
export function parseDockerLauncherConfig(env: Env): DockerLauncherConfig {
  const missing = ["CONTAINER_NETWORK", "CONTAINER_EXTRACTOR_IMAGE"].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`CONTAINER_LAUNCHER=docker also needs ${missing.join(" and ")}`);
  return {
    kind: "docker",
    host: parseDockerHost(env.DOCKER_HOST || DEFAULT_HOST),
    network: networkName(env.CONTAINER_NETWORK ?? ""),
    extractor: {
      image: imageName(env, "CONTAINER_EXTRACTOR_IMAGE"),
      memoryMiB: number(env, "CONTAINER_EXTRACTOR_MEMORY_MB", { fallback: 1024, min: 256, max: 65_536 }),
      cpus: number(env, "CONTAINER_EXTRACTOR_CPUS", { fallback: 1, min: 0.1, max: 64, fraction: true }),
    },
    thumbnail: env.CONTAINER_THUMBNAIL_IMAGE
      ? {
        image: imageName(env, "CONTAINER_THUMBNAIL_IMAGE"),
        // The largest image Serve accepts needs this much. Half of it is for pixels in `/tmp`.
        memoryMiB: number(env, "CONTAINER_THUMBNAIL_MEMORY_MB", { fallback: 4096, min: 256, max: 65_536 }),
        cpus: number(env, "CONTAINER_THUMBNAIL_CPUS", { fallback: 1, min: 0.1, max: 64, fraction: true }),
        // Below the life of the run's grant.
        timeoutSeconds: number(env, "CONTAINER_THUMBNAIL_TIMEOUT_SECONDS", { fallback: 300, min: 10, max: THUMBNAIL_GRANT_SECONDS / 2 }),
      }
      : null,
    maxRunning: number(env, "CONTAINER_MAX_RUNNING", { fallback: 4, min: 1, max: 1000 }),
  };
}

/**
 * The Engine API is root on its machine, and plain TCP has neither encryption
 * nor a login. So TCP is accepted only for a socket proxy nobody outside can
 * reach: on loopback, on a private address, or under a name without a dot, which
 * only the resolver of a container network answers.
 */
export function parseDockerHost(value: string): DockerHost {
  const socketPath = /^unix:\/\/(\/[^\0]+)$/.exec(value)?.[1];
  if (socketPath) return { socketPath };
  const tcp = /^tcp:\/\/(\[[0-9a-f:]+\]|[A-Za-z0-9.-]+):(\d{1,5})\/?$/i.exec(value);
  const port = Number(tcp?.[2]);
  if (!tcp || port < 1 || port > 65_535) throw new Error("DOCKER_HOST must be unix:///path or tcp://host:port");
  const host = tcp[1].replace(/^\[|\]$/g, "").toLowerCase();
  if (!isPrivate(host)) {
    throw new Error("DOCKER_HOST over tcp must be a loopback or private address, or a name without a dot, because it gives full control of that machine");
  }
  return { host, port };
}

function isPrivate(host: string): boolean {
  switch (isIP(host)) {
    case 4:
      return /^(127|10)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(host);
    case 6:
      return host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host);
    default:
      return /^[a-z][a-z0-9-]*$/.test(host);
  }
}

function networkName(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) || FORBIDDEN_NETWORKS.has(value.toLowerCase())) {
    throw new Error("CONTAINER_NETWORK must be the name of a network made for these containers, not a network mode or a default network");
  }
  return value;
}

function imageName(env: Env, name: string): string {
  const value = env[name] ?? "";
  if (value.length > 255 || !/^[a-z0-9][A-Za-z0-9._:/@-]*$/.test(value)) throw new Error(`${name} must be an image name`);
  return value;
}

function number(env: Env, name: string, rules: { fallback: number; min: number; max: number; fraction?: boolean }): number {
  const text = env[name];
  if (!text) return rules.fallback;
  const value = Number(text);
  if (!(rules.fraction ? /^\d+(\.\d+)?$/ : /^\d+$/).test(text) || value < rules.min || value > rules.max) {
    throw new Error(`${name} must be a ${rules.fraction ? "" : "whole "}number from ${rules.min} to ${rules.max}`);
  }
  return value;
}
