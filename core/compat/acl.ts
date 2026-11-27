import type { AccessMode } from "../access/resolve";
import type { OpenAccess } from "../asset/repository";

export type GrantRequest = "grant" | "revoke" | "updateExisting";

export type GrantDecision =
  | { kind: "unchanged"; public: boolean }
  | { kind: "write"; from: OpenAccess; access: OpenAccess }
  | { kind: "refuse"; error: "password_protected" | "no_such_grant" };

const TABLE: Record<AccessMode, Record<GrantRequest, GrantDecision>> = {
  public: {
    grant: { kind: "unchanged", public: true },
    revoke: { kind: "write", from: "public", access: "restricted" },
    updateExisting: { kind: "unchanged", public: true },
  },
  restricted: {
    grant: { kind: "write", from: "restricted", access: "public" },
    revoke: { kind: "unchanged", public: false },
    updateExisting: { kind: "refuse", error: "no_such_grant" },
  },
  password: {
    grant: { kind: "refuse", error: "password_protected" },
    revoke: { kind: "unchanged", public: false },
    updateExisting: { kind: "refuse", error: "no_such_grant" },
  },
};

export function decideGrant(mode: AccessMode, request: GrantRequest): GrantDecision {
  return TABLE[mode][request];
}
