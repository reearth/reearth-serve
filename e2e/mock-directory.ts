/**
 * A small external directory for tests, and a starting point for writing one.
 *
 * It follows docs/external-directory/README.md: the three routes Serve calls,
 * with decisions from docs/external-directory/policy.json. On start it seeds
 * users and workspaces and writes the fixture of the contract suite.
 *
 * Under /test it lets a test change a workspace, read the request log, and
 * plant a fault. Never run it outside tests. A copy that serves real users must
 * first drop the /test routes, the faults, the outages and the request log.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";
import type { Fault, Outage, SeedWorkspace } from "./directory-control";
import type { DirectoryFixture } from "./directory-fixture";
import { MOCK_OIDC, signToken } from "./helpers";

const PORT = parseInt(process.env.MOCK_DIRECTORY_PORT ?? "18996", 10);
const ORIGIN = `http://localhost:${PORT}`;
const ISSUER = `${MOCK_OIDC}/`;
const AUDIENCE = "e2e-audience";
const FIXTURE_PATH = process.env.E2E_DIRECTORY_FIXTURE;

type Policy = { service: string; lowestRole: Record<string, Record<string, string>> };
const policy = JSON.parse(readFileSync(new URL("../docs/external-directory/policy.json", import.meta.url), "utf8")) as Policy;
const RANK = ["reader", "writer", "maintainer", "owner"];

type User = { id: string; sub: string; disabled?: boolean; platformRole?: string };

const users = [
  { id: "u-alice", sub: "dir-alice" },
  { id: "u-mara", sub: "dir-mara" },
  { id: "u-will", sub: "dir-will" },
  { id: "u-rita", sub: "dir-rita" },
  { id: "u-pat", sub: "dir-pat", platformRole: "maintainer" },
  { id: "u-lee", sub: "dir-lee" },
  { id: "u-rex", sub: "dir-rex" },
  { id: "u-dora", sub: "dir-dora" },
  { id: "u-omar", sub: "dir-omar" },
  { id: "u-dina", sub: "dir-dina", disabled: true },
] as const satisfies User[];
type Sub = (typeof users)[number]["sub"];

const member = (user_id: string, role: string) => ({ user_id, role });
const workspaces: SeedWorkspace[] = [
  {
    id: "w-team", name: "Team", alias: "team", deleted_at: null,
    members: [
      member("u-alice", "owner"), member("u-mara", "maintainer"), member("u-will", "writer"),
      member("u-rita", "reader"), member("u-pat", "reader"), member("u-lee", "billing"),
    ],
  },
  { id: "w-closed", name: "Closed", alias: "closed", deleted_at: "2026-03-04T05:06:07Z", members: [member("u-dora", "owner")] },
  { id: "w-omar", name: "Omar", alias: "omar", deleted_at: null, members: [member("u-omar", "owner")] },
];
const REMOVED_USER = "u-rex";

let fault: Fault | null = null;
let outage: Outage | null = null;
const requests: string[] = [];

const jwks = createRemoteJWKSet(new URL(".well-known/jwks.json", ISSUER));

/** Reads a token as if one check were missing from the directory. */
async function subOf(token: string): Promise<string | undefined> {
  if (fault === "ignores-signature") {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).sub;
  }
  if (fault === "accepts-unsigned" && token.endsWith(".")) return decodeJwt(token).sub;
  const { payload } = await jwtVerify(token, jwks, {
    issuer: fault === "ignores-issuer" ? undefined : ISSUER,
    audience: fault === "ignores-audience" ? undefined : AUDIENCE,
    currentDate: fault === "ignores-expiry" ? new Date(0) : undefined,
  });
  return payload.sub;
}

async function callerOf(req: IncomingMessage): Promise<User | null> {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return fault === "accepts-anonymous" ? users[0] : null;
  const sub = await subOf(token).catch(() => undefined);
  if (!sub) return null;
  const user: User | undefined = users.find((candidate) => candidate.sub === sub);
  if (!user) return fault === "accepts-unknown-user" ? users[0] : null;
  return user.disabled && fault !== "accepts-disabled-user" ? null : user;
}

function visibleTo(user: User, askedFor: string | null): unknown[] {
  const subject = fault === "trusts-user-id-parameter" ? askedFor : user.id;
  return workspaces
    .filter((ws) => fault === "lists-every-workspace" || (fault === "lists-all-to-platform-role" && user.platformRole) || ws.members.some((m) => m.user_id === subject) ||
      (fault === "keeps-removed-member" && user.id === REMOVED_USER && ws.id === "w-team"))
    .map((ws) => ({
      ...ws,
      name: fault === "omits-name" ? undefined : ws.name,
      alias: fault === "reports-stale-alias" ? `${ws.alias}-old` : ws.alias,
      deleted_at: fault === "hides-deactivation" ? null : fault === "omits-deleted-at" && !ws.deleted_at ? undefined : ws.deleted_at,
      members: ws.members.flatMap((m) => [{ ...m, role: fault === "reports-others-as-owner" && m.user_id !== user.id ? "owner" : reportedRole(m) }, ...(fault === "lists-member-twice" ? [{ ...m, role: "owner" }] : [])]),
    }));
}

function reportedRole({ user_id, role }: { user_id: string; role: string }): string {
  const user: User | undefined = users.find((candidate) => candidate.id === user_id);
  if (fault === "reports-platform-role" && user?.platformRole) return user.platformRole;
  if (fault === "reports-unknown-role-as-reader" && !RANK.includes(role)) return "reader";
  return role;
}

type Check = { service?: string; resource?: string; action?: string; workspace_alias?: string };

function lowestRole({ service, resource = "", action = "" }: Check): string | undefined {
  if (service !== policy.service || !Object.hasOwn(policy.lowestRole, resource)) return undefined;
  const actions = policy.lowestRole[resource];
  return Object.hasOwn(actions, action) ? actions[action] : undefined;
}

function decide(user: User, check: Check): boolean {
  if (fault === "allows-everything") return true;
  if (fault === "denies-everything") return false;
  const ws = workspaces.find((candidate) => candidate.alias === check.workspace_alias && !candidate.deleted_at);
  const role = ws?.members.find((m) => m.user_id === user.id)?.role ??
    (fault === "allows-non-members-to-read" ? "reader" : undefined);
  if (!role || !RANK.includes(role)) return false;
  const lowest = lowestRole(check);
  if (!lowest || !RANK.includes(lowest)) return fault === "allows-unknown-actions";
  return RANK.indexOf(role) >= RANK.indexOf(lowest);
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

function answer(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

function failAs(mode: Outage["mode"], res: ServerResponse): void {
  switch (mode) {
    case "hang": return;
    case "disconnect": res.destroy(); return;
    case "redirect":
      res.writeHead(307, { Location: `${ORIGIN}/elsewhere` });
      res.end();
      return;
    case "not-json": answer(res, 200, undefined); return;
    case "string-decision": answer(res, 200, { allowed: "true" }); return;
    default: answer(res, mode, { allowed: true });
  }
}

const KNOWN_CHECK_FIELDS = ["service", "resource", "action", "workspace_alias", "resource_id"];

async function directory(req: IncomingMessage, res: ServerResponse, route: string, url: URL): Promise<void> {
  requests.push(route);
  if (outage && outage.route === route) return failAs(outage.mode, res);
  const user = await callerOf(req);
  switch (route) {
    case "GET /api/users/me":
      return user ? answer(res, 200, { id: fault === "answers-another-user" ? "u-omar" : user.id }) : answer(res, 401);
    case "GET /api/workspaces":
      return user ? answer(res, 200, visibleTo(user, url.searchParams.get("user_id"))) : answer(res, 401);
    case "POST /api/permissions/check": {
      if (!user) return answer(res, 401);
      const check = await bodyOf(req);
      if (fault === "refuses-new-fields" && Object.keys(check).some((key) => !KNOWN_CHECK_FIELDS.includes(key))) return answer(res, 400);
      return answer(res, 200, { allowed: decide(user, check) });
    }
    default:
      return answer(res, 404);
  }
}

async function control(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
  switch (route) {
    case "GET /test/requests":
      return answer(res, 200, requests);
    case "PUT /test/fault":
      fault = (await bodyOf(req)).fault as Fault | null;
      return answer(res, 204);
    case "PUT /test/outage":
      outage = (await bodyOf(req)).outage as Outage | null;
      return answer(res, 204);
    case "PATCH /test/team":
      Object.assign(workspaces[0], await bodyOf(req));
      return answer(res, 204);
    default:
      return answer(res, 404);
  }
}

async function fixture(): Promise<DirectoryFixture> {
  const tokenOf = (sub: Sub | "dir-nobody", defect = {}) => signToken({ sub, email: `${sub}@example.com`, name: sub, ...defect });
  const person = async (sub: Sub) => ({ id: users.find((user) => user.sub === sub)!.id, token: await tokenOf(sub) });
  return {
    origin: ORIGIN,
    workspace: { id: "w-team", alias: "team" },
    members: {
      owner: await person("dir-alice"), admin: await person("dir-mara"),
      editor: await person("dir-will"), viewer: await person("dir-rita"),
    },
    viewerWithPlatformRole: await person("dir-pat"),
    memberOutsideContract: await person("dir-lee"),
    removedMember: await person("dir-rex"),
    deactivated: { workspaceId: "w-closed", member: await person("dir-dora") },
    outsider: { ...(await person("dir-omar")), workspaceId: "w-omar" },
    disabled: { token: await tokenOf("dir-dina") },
    unknown: { token: await tokenOf("dir-nobody") },
    invalid: {
      badSignature: await tokenOf("dir-alice", { badSignature: true }),
      wrongIssuer: await tokenOf("dir-alice", { tokenIssuer: "https://other-issuer.example.test/" }),
      wrongAudience: await tokenOf("dir-alice", { audience: "another-app" }),
      expired: await tokenOf("dir-alice", { expiresIn: "-1h" }),
    },
  };
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", ORIGIN);
  const route = `${req.method} ${url.pathname}`;
  return url.pathname.startsWith("/test/") ? control(req, res, route) : directory(req, res, route, url);
}

const server = createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    console.error(error);
    if (!res.headersSent) answer(res, 500);
  });
});

if (FIXTURE_PATH) writeFileSync(FIXTURE_PATH, JSON.stringify(await fixture(), null, 2));
server.listen(PORT, "127.0.0.1", () => console.log(`MOCK_DIRECTORY_READY ${ORIGIN}`));
