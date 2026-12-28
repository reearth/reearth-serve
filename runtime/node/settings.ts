import type { Leases } from "../../adapters/container/launcher";
import { RunEnvironments } from "../../adapters/container/run-env";
import { LibsqlClient } from "../../adapters/libsql/client";
import { S3Client } from "../../adapters/s3/client";
import { isLoopback } from "../../adapters/s3/config";
import { S3Error } from "../../adapters/s3/error";
import { S3FileStorage } from "../../adapters/s3/storage";
import { RunGrantCodec } from "../../core/container/grant";
import { loadConfig, settingParsers, type Env, type NodeConfig } from "./config";
import { PLAIN_NODE, type Platform } from "./platform";

/** Errors stop the server, and warnings do not. Neither names the value of a setting. */
export type SettingsReport = { errors: string[]; warnings: string[] };

const MIN_SECRET_LENGTH = 32;

/** Reads every setting on its own, so that one mistake does not hide the next. */
export function checkSettings(env: Env, platform: Platform = PLAIN_NODE): SettingsReport {
  const errors = new Set<string>();
  let config: NodeConfig | null = null;
  for (const parse of [...settingParsers(platform), (all: Env) => (config = loadConfig(all, platform))]) {
    try {
      parse(env);
    } catch (e) {
      errors.add(e instanceof Error ? e.message : String(e));
    }
  }
  if (!config) return { errors: [...errors], warnings: [] };
  return { errors: [...errors, ...platform.objections(config)], warnings: warningsOf(config) };
}

const WARNINGS: ((config: NodeConfig) => string | false)[] = [
  ({ objectStore }) => !objectStore && "OBJECT_STORE_* is not set: files are kept in memory and lost when the server stops",
  ({ remoteDatabase, sqlitePath }) =>
    !remoteDatabase && sqlitePath === ":memory:" && "neither DATABASE_URL nor SQLITE_PATH is set: metadata is kept in memory and lost when the server stops",
  ({ internalApiSecret }) => !internalApiSecret && "INTERNAL_API_SECRET is not set: the cron endpoint refuses every call, so nothing expires and no thumbnail is made",
  ({ internalApiSecret: secret }) => Boolean(secret && secret.length < MIN_SECRET_LENGTH) && `INTERNAL_API_SECRET is shorter than ${MIN_SECRET_LENGTH} characters`,
  ({ signingSecret: secret }) => Boolean(secret && secret.length < MIN_SECRET_LENGTH) && `SIGNING_SECRET is shorter than ${MIN_SECRET_LENGTH} characters`,
  ({ internalApiSecret, signingSecret }) => Boolean(signingSecret && signingSecret === internalApiSecret) && "SIGNING_SECRET and INTERNAL_API_SECRET are the same: use two, so that losing one does not lose both",
  ({ containerLauncher, containerCallbackUrl, baseUrl }) =>
    containerLauncher !== "none" && containerCallbackUrl.startsWith("http:") && new URL(containerCallbackUrl).hostname === new URL(baseUrl).hostname &&
    "CONTAINER_CALLBACK_URL is http:// on the public host: what containers send can be read on the way. Use an address inside a private network",
  ({ oidcIssuerUrl }) => !oidcIssuerUrl && "OIDC_ISSUER_URL is not set: nobody can sign in",
  ({ oidcIssuerUrl, oidcAudience }) => Boolean(oidcIssuerUrl && !oidcAudience) && "OIDC_AUDIENCE is not set: a token the issuer made for another application may be accepted",
  ({ objectStore }) => Boolean(objectStore && isInternal(objectStore.publicEndpoint)) && "OBJECT_STORE_PUBLIC_ENDPOINT is not set to an address that clients outside can reach, so direct uploads work only inside this network",
];

function warningsOf(config: NodeConfig): string[] {
  return WARNINGS.map((warn) => warn(config)).filter((warning) => warning !== false);
}

/** A name without a dot is one that only a container network knows. */
function isInternal(origin: string): boolean {
  const host = new URL(origin).hostname;
  return isLoopback(host) || !/[.:]/.test(host);
}

/** For a launcher that starts nothing. */
const NO_LEASES: Leases = { takeLease: async () => false, extendLease: async () => false, releaseLease: async () => {} };

/** Asks the database, the object store and the launcher something harmless. Resolves to what is wrong. */
export async function checkConnections({ remoteDatabase, objectStore, containerLauncher, containerCallbackUrl, internalApiSecret }: NodeConfig): Promise<string[]> {
  const probes: Promise<string | null>[] = [];
  if (remoteDatabase) probes.push(problemOf(() => new LibsqlClient(remoteDatabase).execute("SELECT 1"), describeError));
  const storage = objectStore && new S3FileStorage(new S3Client(objectStore));
  if (storage) probes.push(problemOf(() => storage.get("assets/settings-check"), describeStoreError));
  if (containerLauncher !== "none" && storage && internalApiSecret) {
    const environments = new RunEnvironments({ grants: new RunGrantCodec(internalApiSecret), callbackUrl: containerCallbackUrl, archiveIndex: false });
    probes.push(problemOf(() => containerLauncher.create({ environments, storage, leases: NO_LEASES, phaseOf: async () => "running" }).check(), describeError));
  }
  return (await Promise.all(probes)).filter((problem) => problem !== null);
}

async function problemOf(probe: () => Promise<unknown>, describe: (e: unknown) => string): Promise<string | null> {
  try {
    await probe();
    return null;
  } catch (e) {
    return describe(e);
  }
}

function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function describeStoreError(e: unknown): string {
  if (e instanceof S3Error && e.status === 403) {
    return "the object store refused the key: check the key, OBJECT_STORE_REGION, and that the key may list the bucket (s3:ListBucket), without which a missing file looks like a forbidden one";
  }
  return describeError(e);
}

/** The program behind `check`. */
export async function runCheck(args: readonly string[], env: Env, platform: Platform = PLAIN_NODE): Promise<void> {
  if (args.some((arg) => arg !== "--connect")) {
    console.error("usage: check [--connect]");
    process.exitCode = 2;
    return;
  }
  const { errors, warnings } = checkSettings(env, platform);
  if (errors.length === 0 && args.includes("--connect")) errors.push(...(await checkConnections(loadConfig(env, platform))));
  for (const warning of warnings) console.warn(`warning: ${warning}`);
  for (const error of errors) console.error(`error: ${error}`);
  if (errors.length === 0) console.log("The settings are valid.");
  else process.exitCode = 1;
}
