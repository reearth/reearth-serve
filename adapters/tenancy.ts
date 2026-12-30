import type { KeyValue } from "../core/kv/port";
import type { SqlClient } from "../core/sql/port";
import type { UserCaller } from "../core/auth/types";
import type { Tenancy } from "../core/tenancy/port";
import { admitOnly, AdmittedAuthorizer, parseAdmittedWorkspaces, type AdmittedWorkspaces } from "../core/tenancy/admitted";
import { withServiceClients } from "../core/tenancy/service-clients";
import { CerbosAuthorizer, type Authorizer } from "../core/auth/authorizer";
import { logSlowDecisions, type OnDecision } from "../core/auth/decision-log";
import { SimpleAuthorizer } from "../core/auth/permissions";
import { LocalTenancy } from "./sql/tenancy";

type Backend =
  | { kind: "local" }
  | { kind: "cerbos"; endpoint: string }
  | { kind: "external"; origin: string; issuer: string; admitted?: AdmittedWorkspaces };

export type TenancyConfig = Backend & {
  /** Log each authorization decision that takes at least this long. Absent is off. */
  slowDecisionMs?: number;
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const loggedLines = new Set<string>();

function logOnce(level: "log" | "warn", line: string): void {
  if (loggedLines.has(line)) return;
  loggedLines.add(line);
  console[level](line);
}

type TenancyEnv = {
  CERBOS_ENDPOINT?: string;
  EXTERNAL_DIRECTORY_URL?: string;
  /** The old name of `EXTERNAL_DIRECTORY_URL`. */
  ACCOUNTS_URL?: string;
  REQUIRE_EXTERNAL_DIRECTORY?: string;
  ADMITTED_WORKSPACES?: string;
  OIDC_ISSUER_URL?: string;
  OIDC_AUDIENCE?: string;
  AUTHORIZATION_SLOW_LOG_MS?: string;
};

export function parseTenancyConfig(env: TenancyEnv): TenancyConfig {
  const slowDecisionMs = parseSlowDecisionMs(env.AUTHORIZATION_SLOW_LOG_MS);
  return { ...parseBackend(env), ...(slowDecisionMs !== null && { slowDecisionMs }) };
}

// `unknown`, because a number written in wrangler.toml arrives as one.
function parseSlowDecisionMs(raw: unknown): number | null {
  if (raw === undefined) return null;
  const ms = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(ms)) {
    throw new Error("AUTHORIZATION_SLOW_LOG_MS must be a whole number of milliseconds, or unset to log no decision");
  }
  return ms;
}

function parseBackend(env: TenancyEnv): Backend {
  const admitted = parseAdmittedWorkspaces(env.ADMITTED_WORKSPACES);
  const endpoint = env.CERBOS_ENDPOINT;
  const required = env.REQUIRE_EXTERNAL_DIRECTORY !== undefined;
  if (required && env.REQUIRE_EXTERNAL_DIRECTORY !== "true") throw new Error('REQUIRE_EXTERNAL_DIRECTORY must be "true" or unset');

  const current = directoryOrigin("EXTERNAL_DIRECTORY_URL", env.EXTERNAL_DIRECTORY_URL);
  const old = directoryOrigin("ACCOUNTS_URL", env.ACCOUNTS_URL);
  const origin = current ?? old;
  if (origin !== null) {
    const setting = current === null ? "ACCOUNTS_URL" : "EXTERNAL_DIRECTORY_URL";
    if (current !== null && old !== null && current !== old) {
      throw new Error("EXTERNAL_DIRECTORY_URL and its old name ACCOUNTS_URL are set to different origins");
    }
    if (endpoint) throw new Error(`Set at most one of ${setting} and CERBOS_ENDPOINT`);
    const issuer = env.OIDC_ISSUER_URL;
    if (!issuer?.trim()) throw new Error(`${setting} needs OIDC_ISSUER_URL, because the external directory decides only for signed-in callers`);
    if (current !== null && !env.OIDC_AUDIENCE?.trim()) {
      throw new Error("EXTERNAL_DIRECTORY_URL needs OIDC_AUDIENCE, because Serve sends each caller's token to the external directory");
    }
    logOnce("log", `Tenancy: external directory ${origin}, from ${setting}`);
    if (current === null) {
      logOnce("warn", `ACCOUNTS_URL is the old name of EXTERNAL_DIRECTORY_URL, and a later release will refuse it on its own. Set EXTERNAL_DIRECTORY_URL to ${origin} and keep ACCOUNTS_URL until that release runs`);
      if (!env.OIDC_AUDIENCE?.trim()) {
        logOnce("warn", `OIDC_AUDIENCE is not set, so Serve accepts tokens issued for other applications and sends them to ${origin}. EXTERNAL_DIRECTORY_URL requires it`);
      }
    }
    if (admitted) logOnce("log", `Tenancy: ${admitted.size} workspaces admitted, from ADMITTED_WORKSPACES`);
    return { kind: "external", origin, issuer, ...(admitted && { admitted }) };
  }
  if (admitted) throw new Error("ADMITTED_WORKSPACES needs EXTERNAL_DIRECTORY_URL");
  if (required) throw new Error("REQUIRE_EXTERNAL_DIRECTORY is true, but EXTERNAL_DIRECTORY_URL is not set");
  if (!endpoint) {
    logOnce("log", "Tenancy: local directory");
    return { kind: "local" };
  }
  if (!httpUrl(endpoint)) throw new Error("CERBOS_ENDPOINT must be an http or https URL");
  logOnce("log", "Tenancy: local directory, with decisions from CERBOS_ENDPOINT");
  return { kind: "cerbos", endpoint };
}

/** A blank value is an error, not "unset": unset means the local directory. */
function directoryOrigin(setting: string, raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (typeof raw !== "string") throw new Error(`${setting} must be a string`);
  const value = raw.trim();
  if (!value) throw new Error(`${setting} is set but blank. Give it a value or remove it`);
  const url = httpUrl(value);
  if (!url) throw new Error(`${setting} must be an http or https URL`);
  if (url.username || url.password || url.pathname !== "/" || /[?#]/.test(value)) {
    throw new Error(`${setting} must be an origin, with no userinfo, path, query or fragment`);
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`${setting} must use https unless its host is localhost, 127.0.0.1 or [::1]`);
  }
  return url.origin;
}

function httpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function buildTenancy(config: TenancyConfig, deps: { sql: SqlClient; kv: KeyValue }): Tenancy {
  const clients = withServiceClients(buildBackend(config, deps), serviceAuthorizer(config));
  const tenancy = config.kind === "external" && config.admitted ? admitOnly(clients, config.admitted) : clients;
  return config.slowDecisionMs === undefined ? tenancy : observed(tenancy, logSlowDecisions(config.slowDecisionMs));
}

function observed(tenancy: Tenancy, onDecision: OnDecision): Tenancy {
  return {
    async enter(caller, options) {
      const { user, scope } = await tenancy.enter(caller, options);
      return { user, scope: { ...scope, onDecision } };
    },
  };
}

function buildBackend(config: Backend, deps: { sql: SqlClient; kv: KeyValue }): Tenancy<UserCaller> {
  switch (config.kind) {
    case "local":
      return new LocalTenancy(deps.sql, new SimpleAuthorizer());
    case "cerbos":
      return new LocalTenancy(deps.sql, new CerbosAuthorizer(config.endpoint));
    case "external":
      return lazyExternalDirectory({ origin: config.origin, issuer: config.issuer, kv: deps.kv });
  }
}

export function serviceAuthorizer(config: TenancyConfig): Authorizer {
  if (config.kind === "external" && config.admitted) return new AdmittedAuthorizer(config.admitted);
  return config.kind === "cerbos" ? new CerbosAuthorizer(config.endpoint) : new SimpleAuthorizer();
}

function lazyExternalDirectory(opts: { origin: string; issuer: string; kv: KeyValue }): Tenancy<UserCaller> {
  let loaded: Promise<Tenancy<UserCaller>> | null = null;
  return {
    async enter(caller, options) {
      loaded ??= import("./external-directory").then(
        ({ externalDirectoryTenancy }) => externalDirectoryTenancy(opts),
        (error: unknown) => {
          loaded = null;
          throw error;
        },
      );
      return (await loaded).enter(caller, options);
    },
  };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test.each<[TenancyConfig, string]>([
    [{ kind: "local" }, "SimpleAuthorizer"],
    [{ kind: "external", origin: "https://directory.example.test", issuer: "https://idp.example.test/" }, "SimpleAuthorizer"],
    [{ kind: "cerbos", endpoint: "http://pdp" }, "CerbosAuthorizer"],
  ])("service principals in %o mode are decided by %s", (config, name) => {
    expect(serviceAuthorizer(config).constructor.name).toBe(name);
  });
}
