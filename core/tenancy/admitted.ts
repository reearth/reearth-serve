import type { Authorizer, AuthzRequest } from "../auth/authorizer";
import { withinPolicy } from "../auth/permissions";
import type { Tenancy } from "./port";

export type AdmittedWorkspaces = ReadonlySet<string>;

export function parseAdmittedWorkspaces(raw: unknown): AdmittedWorkspaces | null {
  if (raw === undefined) return null;
  if (typeof raw !== "string") throw new Error("ADMITTED_WORKSPACES must be a comma-separated string of workspace ids");
  const ids = raw.split(",").map((id) => id.trim());
  for (const id of ids) {
    if (!id) throw new Error("ADMITTED_WORKSPACES contains an empty workspace id");
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("ADMITTED_WORKSPACES ids may contain only A-Z, a-z, 0-9, _ and -");
  }
  return new Set(ids);
}

export function admitOnly(tenancy: Tenancy, admitted: AdmittedWorkspaces): Tenancy {
  return {
    async enter(caller, options) {
      const { user, scope } = await tenancy.enter(caller, options);
      const { members, workspaces } = scope;
      return {
        user: user && { ...user, workspacesOnly: true },
        scope: {
          ...scope,
          admin: null,
          members: {
            find: async (id, userId) => admitted.has(id) ? members.find(id, userId) : null,
            list: async (id, page) => admitted.has(id) ? members.list(id, page) : { members: [] },
            listForCaller: async () => (await members.listForCaller()).filter((m) => admitted.has(m.workspaceId)),
          },
          workspaces: {
            find: async (id) => admitted.has(id) ? workspaces.find(id) : null,
            findMany: async (ids) => {
              const listed = ids.filter((id) => admitted.has(id));
              return listed.length ? workspaces.findMany(listed) : [];
            },
          },
        },
      };
    },
  };
}

export class AdmittedAuthorizer implements Authorizer {
  constructor(private readonly admitted: AdmittedWorkspaces) {}

  async check(req: AuthzRequest): Promise<boolean> {
    return this.admitted.has(req.workspaceId) && withinPolicy(req);
  }
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test("workspace ids are case sensitive and ignore surrounding spaces", () => {
    expect(parseAdmittedWorkspaces(undefined)).toBeNull();
    expect(parseAdmittedWorkspaces(" A-1, a_2 , A-1 ")).toEqual(new Set(["A-1", "a_2"]));
  });

  test.each([null, 1, {}, "", " ", ",ws", "ws, ,other", "ws,", "*", "a b", "ws.1", "é"])("rejects %j", (raw) => {
    expect(() => parseAdmittedWorkspaces(raw)).toThrow(/^ADMITTED_WORKSPACES/);
  });
}
