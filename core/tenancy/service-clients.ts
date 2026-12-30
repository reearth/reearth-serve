import type { Authorizer } from "../auth/authorizer";
import { serviceUserId } from "../auth/service-clients";
import type { AuthUser, ServiceClient, UserCaller } from "../auth/types";
import type { Member } from "../member/model";
import type { Tenancy, TenantScope } from "./port";

export function withServiceClients(backend: Tenancy<UserCaller>, authorizer: Authorizer): Tenancy {
  return {
    enter: async (caller, options) =>
      caller?.kind === "service" ? enterService(caller.client, authorizer) : backend.enter(caller, options),
  };
}

function enterService(client: ServiceClient, authorizer: Authorizer): { user: AuthUser; scope: TenantScope } {
  const userId = serviceUserId(client.id);
  const memberships = client.workspaces.map((workspaceId): Member => ({ workspaceId, userId, role: client.role, createdAt: 0, updatedAt: 0 }));
  return {
    user: { id: userId, sub: client.sub, clientId: client.id },
    scope: {
      workspaces: { find: async () => null, findMany: async () => [] },
      members: {
        find: async (workspaceId, id) => memberships.find((m) => m.workspaceId === workspaceId && m.userId === id) ?? null,
        list: async () => ({ members: [] }),
        listForCaller: async () => memberships,
      },
      authorizer,
      admin: null,
    },
  };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test("a program is a member of the workspaces of its entry, and no one else is one", async () => {
    const client: ServiceClient = { id: "svc-a", sub: "svc-a@clients", workspaces: ["ws1"], role: "editor" };
    const tenancy = withServiceClients({ enter: async () => { throw new Error("the backend was asked"); } }, { check: async () => true });
    const { members } = (await tenancy.enter({ kind: "service", client })).scope;
    expect(await members.find("ws1", "service:svc-a")).toMatchObject({ role: "editor" });
    expect(await members.find("ws1", "alice")).toBeNull();
    expect(await members.find("ws2", "service:svc-a")).toBeNull();
  });
}
