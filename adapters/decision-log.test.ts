import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Context } from "hono";
import { accessCtx, authorizeProject, authorizeWorkspace, type AccessContext } from "../core/auth/access";
import { BearerCredential } from "../core/auth/types";
import { TenancyUnavailableError } from "../core/tenancy/port";
import type { AppEnv } from "../core/types";
import { MemoryKeyValue } from "./memory/memory-kv";
import { createSqliteClient } from "./memory/sqlite-node";
import { SqlProjectStore } from "./sql/stores";
import { buildTenancy, parseTenancyConfig } from "./tenancy";

const WORKSPACE = "w-secret-team";
const PROJECT = "p-secret-map";
const TOKEN = "secret-token";
const DIRECTORY = {
  OIDC_ISSUER_URL: "https://idp.test/",
  OIDC_AUDIENCE: "serve",
  EXTERNAL_DIRECTORY_URL: "https://directory.test",
};

let clock = 0;
let check: () => Response;
let lines: unknown[];

/** A directory that needs 40 ms for each answer. */
async function directory(input: string | URL | Request): Promise<Response> {
  clock += 40;
  const { pathname } = new URL(String(input));
  if (pathname === "/api/users/me") return Response.json({ id: "u-secret-alice" });
  if (pathname === "/api/permissions/check") return check();
  return Response.json([{ id: WORKSPACE, name: "Team", alias: "team", members: [{ user_id: "u-secret-alice", role: "writer" }] }]);
}

async function signedIn(env: Record<string, string>): Promise<AccessContext> {
  const sql = createSqliteClient();
  const projects = new SqlProjectStore(sql);
  await projects.save({ id: PROJECT, name: "Map", createdAt: 0, updatedAt: 0, ownerId: "u-secret-bob", workspaceId: WORKSPACE });
  const { user, scope } = await buildTenancy(parseTenancyConfig(env), { sql, kv: new MemoryKeyValue() })
    .enter({ kind: "user", sub: "idp|secret-alice", credential: new BearerCredential(TOKEN) });
  const variables: Record<string, unknown> = { user, sessionId: null, projects, tenancy: scope };
  return accessCtx({ get: (key: string) => variables[key] } as unknown as Context<AppEnv>);
}

beforeEach(() => {
  clock = 1_000;
  lines = [];
  check = () => Response.json({ allowed: true });
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    if (line.startsWith("{")) lines.push(JSON.parse(line));
  });
  vi.stubGlobal("fetch", directory);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AUTHORIZATION_SLOW_LOG_MS", () => {
  test("logs the membership read and the check as one decision", async () => {
    const access = await signedIn({ ...DIRECTORY, AUTHORIZATION_SLOW_LOG_MS: "80" });
    expect((await authorizeProject(access, PROJECT, "create_asset")).ok).toBe(true);
    expect(lines).toEqual([{ event: "authorization_decision", kind: "project", action: "create_asset", outcome: "allowed", ms: 80 }]);
  });

  test("logs nothing for a decision below the limit", async () => {
    const access = await signedIn({ ...DIRECTORY, AUTHORIZATION_SLOW_LOG_MS: "81" });
    await authorizeProject(access, PROJECT, "create_asset");
    expect(lines).toEqual([]);
  });

  test("logs nothing while unset", async () => {
    const access = await signedIn(DIRECTORY);
    await authorizeProject(access, PROJECT, "create_asset");
    expect(lines).toEqual([]);
  });

  test("logs refusals and failures with their class, and passes them on unchanged", async () => {
    const access = await signedIn({ ...DIRECTORY, AUTHORIZATION_SLOW_LOG_MS: "0" });
    expect(await authorizeWorkspace(access, "w-other", "read")).toEqual({ ok: false, reason: "not_found" });
    check = () => Response.json({ allowed: false });
    expect(await authorizeWorkspace(access, WORKSPACE, "read")).toEqual({ ok: false, reason: "forbidden" });
    check = () => new Response(null, { status: 500 });
    await expect(authorizeProject(access, PROJECT, "read")).rejects.toThrow(TenancyUnavailableError);
    expect(lines).toMatchObject([
      { kind: "workspace", action: "read", outcome: "not_found", ms: 40 },
      { kind: "workspace", action: "read", outcome: "forbidden", ms: 40 },
      { kind: "project", action: "read", outcome: "error", ms: 40 },
    ]);
  });

  test("names no caller, workspace, project or token", async () => {
    const access = await signedIn({ ...DIRECTORY, AUTHORIZATION_SLOW_LOG_MS: "0" });
    await authorizeProject(access, PROJECT, "read");
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain("secret");
  });

  test("works with the local directory", async () => {
    const access = await signedIn({ AUTHORIZATION_SLOW_LOG_MS: "0" });
    await authorizeProject(access, PROJECT, "read");
    expect(lines).toMatchObject([{ kind: "project", action: "read", outcome: "not_found" }]);
  });

  test.each(["", " ", "-1", "1.5", "50ms", "true", "9007199254740992"])("%j is a config error that names the setting", (value) => {
    expect(() => parseTenancyConfig({ AUTHORIZATION_SLOW_LOG_MS: value })).toThrow("AUTHORIZATION_SLOW_LOG_MS");
  });
});
