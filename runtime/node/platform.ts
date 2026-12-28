import type { LauncherSetup } from "../../adapters/container/launcher";
import { setUpDockerLauncher } from "../../adapters/docker/launcher";
import type { CredentialSource } from "../../adapters/s3/config";
import type { Env, NodeConfig } from "./config";

/**
 * What the place a server runs in adds to the Node runtime (ADR-012 §1). Each
 * cloud has a composition root that passes its own, so this runtime imports no
 * adapter of a cloud.
 */
export type Platform = {
  /** By the value of `CONTAINER_LAUNCHER`. Each reads its settings and throws when one is wrong. */
  launchers: Record<string, (env: Env) => LauncherSetup>;
  /** Null when `OBJECT_STORE_*` holds the key. */
  storeCredentials: ((env: Env) => CredentialSource) | null;
  /** False where the process gets no processor time once its requests are answered. */
  runsBetweenRequests: boolean;
  /** Why the server must not start here, although each setting is valid. */
  objections(config: NodeConfig): string[];
};

export const PLAIN_NODE: Platform = {
  launchers: { docker: setUpDockerLauncher },
  storeCredentials: null,
  runsBetweenRequests: true,
  objections: () => [],
};

/** For clouds whose machines lose their disk when they stop, and where many of them serve at once. */
export function objectionsOfCloud({ remoteDatabase, objectStore, internalApiSecret, oidcIssuerUrl, oidcAudience }: NodeConfig): string[] {
  const objections: string[] = [];
  if (!remoteDatabase) objections.push("DATABASE_URL is not set: metadata on this machine is lost when it stops");
  if (!objectStore) objections.push("OBJECT_STORE_* is not set: files on this machine are lost when it stops");
  if ((internalApiSecret ?? "").length < 32) objections.push("INTERNAL_API_SECRET must have at least 32 characters");
  if (oidcIssuerUrl && !oidcAudience) objections.push("OIDC_AUDIENCE is not set: a token the issuer made for another application would be accepted");
  return objections;
}
