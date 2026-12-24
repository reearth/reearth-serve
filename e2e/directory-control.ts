/** The test-only controls of `mock-directory.ts`. */
export type SeedWorkspace = {
  id: string;
  name: string;
  alias: string;
  deleted_at: string | null;
  members: { user_id: string; role: string }[];
};

export type Outage = {
  route: "GET /api/users/me" | "GET /api/workspaces" | "POST /api/permissions/check";
  mode: 201 | 403 | 429 | 500 | "hang" | "disconnect" | "redirect" | "not-json" | "string-decision";
};

/** The rules of the contract that each fault breaks, named as in `directory-contract.ts`. */
export const FAULTS = {
  "answers-another-user": ["GET /api/users/me answers the token's own user"],
  "accepts-anonymous": ["no token answers 401 on every route"],
  "accepts-unknown-user": ["a token of an unknown user answers 401 on every route"],
  "accepts-disabled-user": ["a token of a disabled user answers 401 on every route"],
  "ignores-signature": ["a token with a bad signature answers 401 on every route"],
  "accepts-unsigned": ["an unsigned token answers 401 on every route"],
  "ignores-issuer": ["a token from another issuer answers 401 on every route"],
  "ignores-audience": ["a token for another audience answers 401 on every route"],
  "ignores-expiry": ["an expired token answers 401 on every route"],
  "reports-platform-role": ["a platform-wide role does not change the reported role"],
  "reports-others-as-owner": ["a workspace reports each member's assigned role"],
  "omits-name": ["Serve can read the workspaces of every member"],
  "reports-stale-alias": ["Serve can read the workspaces of every member"],
  "lists-member-twice": ["no workspace or member is listed twice"],
  "reports-unknown-role-as-reader": ["a role outside the contract is not reported as a contract role"],
  "omits-deleted-at": ["every workspace carries deleted_at"],
  "hides-deactivation": ["a deactivated workspace is left out or has a deleted_at time"],
  "lists-all-to-platform-role": ["a caller sees only workspaces they belong to"],
  "lists-every-workspace": ["a caller sees only workspaces they belong to"],
  "keeps-removed-member": ["a caller sees only workspaces they belong to"],
  "trusts-user-id-parameter": ["naming another user in user_id shows none of their other workspaces"],
  "allows-everything": ["reader", "writer", "maintainer"].map((role) => `${role} is allowed exactly the actions of policy.json`),
  "denies-everything": ["owner is allowed exactly the actions of policy.json"],
  "allows-non-members-to-read": ["a caller without a contract role in the workspace is denied every action"],
  "allows-unknown-actions": ["an unknown service, resource or action is not allowed"],
  "refuses-new-fields": ["a permission check ignores JSON fields it does not know"],
} as const satisfies Record<string, readonly string[]>;

export type Fault = keyof typeof FAULTS;

async function send(origin: string, method: string, path: string, body: unknown): Promise<void> {
  const res = await fetch(`${origin}/test${path}`, { method, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} /test${path}: ${res.status}`);
}

export function directoryControl(origin: string) {
  return {
    setFault: (fault: Fault | null) => send(origin, "PUT", "/fault", { fault }),
    setOutage: (outage: Outage | null) => send(origin, "PUT", "/outage", { outage }),
    patchTeam: (patch: Partial<SeedWorkspace>) => send(origin, "PATCH", "/team", patch),
    requests: async (): Promise<string[]> => (await fetch(`${origin}/test/requests`)).json() as Promise<string[]>,
  };
}
