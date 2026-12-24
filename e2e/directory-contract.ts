import { decodeJwt, UnsecuredJWT } from "jose";
import { expect } from "vitest";
import { DIRECTORY_SERVICE, DirectoryClient, toDirectoryRole, type ResourceCheck, type WorkspaceAlias } from "../adapters/external-directory";
import { BearerCredential } from "../core/auth/types";
import { allows, policyEntries, type PolicyEntry } from "../core/auth/permissions";
import { roleSchema, type Role } from "../shared/api";
import type { DirectoryFixture } from "./directory-fixture";

export type ContractRule = { name: string; check: () => Promise<void> };
type Person = { id: string; token: string };
type WireWorkspace = { id: string; deleted_at?: string | null; members: { user_id?: string; role: string }[] };

const PROJECT_ID = "contract-project";
const CONTRACT_ROLES = roleSchema.options.map(toDirectoryRole) as string[];
const EXPIRED_FOR_SECONDS = 600;

function checkOf(entry: PolicyEntry): ResourceCheck {
  return entry.kind === "project" ? { ...entry, projectId: PROJECT_ID } : entry;
}

function granted(role: Role, entry: PolicyEntry): boolean {
  return entry.kind === "workspace" ? allows(role, entry.kind, entry.action) : allows(role, entry.kind, entry.action);
}

export function contractRules(fixture: DirectoryFixture): ContractRule[] {
  const { origin, workspace, members, invalid, outsider } = fixture;
  const client = new DirectoryClient(origin);
  const everyone: Person[] = [
    ...Object.values(members), fixture.viewerWithPlatformRole, fixture.memberOutsideContract, fixture.removedMember,
    fixture.deactivated.member, outsider,
  ];

  function request(token: string | null, method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    return fetch(`${origin}${path}`, {
      method,
      redirect: "manual",
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const readCheck = { service: DIRECTORY_SERVICE, resource: "workspace", action: "read", workspace_alias: workspace.alias };

  async function workspacesOf(token: string, userId: string): Promise<WireWorkspace[]> {
    const res = await request(token, "GET", `/api/workspaces?user_id=${encodeURIComponent(userId)}`);
    expect(res.status).toBe(200);
    return await res.json() as WireWorkspace[];
  }

  async function reportedRole({ id, token }: Person): Promise<string | undefined> {
    const team = (await workspacesOf(token, id)).find((ws) => ws.id === workspace.id);
    return team?.members.find((member) => member.user_id === id)?.role;
  }

  async function allowedActions(token: string): Promise<string[]> {
    const allowed: string[] = [];
    for (const entry of policyEntries()) {
      const check = { workspaceAlias: workspace.alias as WorkspaceAlias, ...checkOf(entry) };
      if (await client.checkPermission(new BearerCredential(token), check)) allowed.push(`${entry.kind}.${entry.action}`);
    }
    return allowed;
  }

  const refused: Record<string, string | null> = {
    "no token": null,
    "a token of an unknown user": fixture.unknown.token,
    "a token of a disabled user": fixture.disabled.token,
    "a token with a bad signature": invalid.badSignature,
    "an unsigned token": new UnsecuredJWT(decodeJwt(members.owner.token)).encode(),
    "a token from another issuer": invalid.wrongIssuer,
    "a token for another audience": invalid.wrongAudience,
    "an expired token": invalid.expired,
  };

  return [
    {
      name: "the fixture's invalid tokens belong to a member and carry only their own defect",
      async check() {
        const valid = decodeJwt(members.owner.token);
        const memberSubs = Object.values(members).map(({ token }) => decodeJwt(token).sub);
        const now = Date.now() / 1000;
        for (const [defect, token] of Object.entries(invalid)) {
          const claims = decodeJwt(token);
          expect({
            defect,
            ofMember: memberSubs.includes(claims.sub),
            wrongIssuer: claims.iss !== valid.iss,
            wrongAudience: JSON.stringify(claims.aud) !== JSON.stringify(valid.aud),
            expired: (claims.exp ?? 0) <= now,
          }).toEqual({
            defect,
            ofMember: true,
            wrongIssuer: defect === "wrongIssuer",
            wrongAudience: defect === "wrongAudience",
            expired: defect === "expired",
          });
        }
        expect(decodeJwt(invalid.expired).exp).toBeLessThan(now - EXPIRED_FOR_SECONDS);
      },
    },
    {
      name: "the fixture's disabled and unknown tokens are refused only because of their user",
      async check() {
        const valid = decodeJwt(members.owner.token);
        for (const { token } of [fixture.disabled, fixture.unknown]) {
          const claims = decodeJwt(token);
          expect({ iss: claims.iss, aud: claims.aud }).toEqual({ iss: valid.iss, aud: valid.aud });
          expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
        }
      },
    },
    {
      name: "GET /api/users/me answers the token's own user",
      async check() {
        for (const { id, token } of everyone) expect(await client.me(new BearerCredential(token))).toBe(id);
      },
    },
    ...Object.entries(refused).map(([what, token]) => ({
      name: `${what} answers 401 on every route`,
      async check() {
        const statuses = await Promise.all([
          request(token, "GET", "/api/users/me"),
          request(token, "GET", `/api/workspaces?user_id=${encodeURIComponent(members.owner.id)}`),
          request(token, "POST", "/api/permissions/check", readCheck),
        ]).then((answers) => answers.map((res) => res.status));
        expect(statuses).toEqual([401, 401, 401]);
      },
    })),
    {
      name: "Serve can read the workspaces of every member",
      async check() {
        for (const { id, token } of everyone) await client.workspacesOf(new BearerCredential(token), id);
        for (const { id, token } of Object.values(members)) {
          const listed = await client.workspacesOf(new BearerCredential(token), id);
          expect(listed.find((ws) => ws.id === workspace.id)?.alias).toBe(workspace.alias);
        }
      },
    },
    {
      name: "a workspace reports each member's assigned role",
      async check() {
        for (const viewer of Object.values(members)) {
          const team = (await workspacesOf(viewer.token, viewer.id)).find((ws) => ws.id === workspace.id);
          for (const role of roleSchema.options) {
            expect(team?.members.find((member) => member.user_id === members[role].id)?.role).toBe(toDirectoryRole(role));
          }
        }
      },
    },
    {
      name: "a platform-wide role does not change the reported role",
      async check() {
        expect(await reportedRole(fixture.viewerWithPlatformRole)).toBe(toDirectoryRole("viewer"));
      },
    },
    {
      name: "no workspace or member is listed twice",
      async check() {
        for (const { id, token } of everyone) {
          const listed = await workspacesOf(token, id);
          for (const ids of [listed.map((ws) => ws.id), ...listed.map((ws) => ws.members.flatMap((m) => m.user_id ?? []))]) {
            expect(ids).toEqual([...new Set(ids)]);
          }
        }
      },
    },
    {
      name: "a role outside the contract is not reported as a contract role",
      async check() {
        expect(CONTRACT_ROLES).not.toContain(await reportedRole(fixture.memberOutsideContract));
      },
    },
    {
      name: "every workspace carries deleted_at",
      async check() {
        for (const { id, token } of [members.owner, fixture.deactivated.member]) {
          for (const ws of await workspacesOf(token, id)) expect(ws).toHaveProperty("deleted_at");
        }
      },
    },
    {
      name: "a deactivated workspace is left out or has a deleted_at time",
      async check() {
        const { workspaceId, member } = fixture.deactivated;
        const listed = (await workspacesOf(member.token, member.id)).filter((ws) => ws.id === workspaceId);
        expect(listed.filter((ws) => !ws.deleted_at)).toEqual([]);
      },
    },
    {
      name: "a caller sees only workspaces they belong to",
      async check() {
        expect((await workspacesOf(outsider.token, outsider.id)).map((ws) => ws.id)).toContain(outsider.workspaceId);
        for (const { id, token } of [outsider, fixture.removedMember]) {
          expect((await workspacesOf(token, id)).map((ws) => ws.id)).not.toContain(workspace.id);
        }
        const { id, token } = fixture.viewerWithPlatformRole;
        const others = [outsider.workspaceId, fixture.deactivated.workspaceId];
        expect((await workspacesOf(token, id)).filter((ws) => others.includes(ws.id))).toEqual([]);
      },
    },
    {
      name: "naming another user in user_id shows none of their other workspaces",
      async check() {
        for (const [caller, other, hidden] of [
          [outsider, members.owner, workspace.id],
          [fixture.viewerWithPlatformRole, outsider, outsider.workspaceId],
        ] as const) {
          const res = await request(caller.token, "GET", `/api/workspaces?user_id=${encodeURIComponent(other.id)}`);
          expect([200, 401]).toContain(res.status);
          if (res.status !== 200) continue;
          expect((await res.json() as WireWorkspace[]).map((ws) => ws.id)).not.toContain(hidden);
        }
      },
    },
    ...roleSchema.options.map((role) => ({
      name: `${toDirectoryRole(role)} is allowed exactly the actions of policy.json`,
      async check() {
        const expected = policyEntries().filter((entry) => granted(role, entry)).map((entry) => `${entry.kind}.${entry.action}`);
        expect(await allowedActions(members[role].token)).toEqual(expected);
      },
    })),
    {
      name: "a caller without a contract role in the workspace is denied every action",
      async check() {
        for (const [who, { token }] of Object.entries({ outsider, removed: fixture.removedMember, outside: fixture.memberOutsideContract })) {
          expect({ who, allowed: await allowedActions(token) }).toEqual({ who, allowed: [] });
        }
      },
    },
    {
      name: "an unknown service, resource or action is not allowed",
      async check() {
        for (const unknown of [{ service: "not-serve" }, { resource: "not-a-resource" }, { action: "not_an_action" }, { action: "toString" }]) {
          const res = await request(members.owner.token, "POST", "/api/permissions/check", { ...readCheck, ...unknown });
          expect({ unknown, body: await res.text() }).not.toMatchObject({ body: expect.stringMatching(/"allowed"\s*:\s*true/) });
        }
      },
    },
    {
      name: "a permission check ignores JSON fields it does not know",
      async check() {
        const res = await request(members.viewer.token, "POST", "/api/permissions/check", { ...readCheck, added_later: { any: 1 } });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ allowed: true });
      },
    },
  ];
}
