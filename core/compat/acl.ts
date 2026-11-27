import type { AccessMode } from "../access/resolve";

/**
 * The one object ACL grant Serve can express: `allUsers` reading the object,
 * which is ADR-014 `public` (ADR-019 §3, Visibility). Every other entity and
 * role is refused before it gets here, so no request can name a grant wider
 * or narrower than the asset's access mode.
 *
 * `touch` is a PATCH, which updates an existing entry and never creates one.
 */
export type GrantRequest = "grant" | "revoke" | "touch";

export type GrantDecision =
  | { kind: "unchanged"; public: boolean }
  | { kind: "write"; access: "public" | "restricted" }
  | { kind: "refuse"; error: "password_protected" | "no_such_grant" };

/**
 * A password asset never becomes public through an ACL, and a revoke leaves
 * its password in place: allUsers already cannot read it, and dropping to
 * `restricted` would lock out everyone who holds the password.
 */
const TABLE: Record<AccessMode, Record<GrantRequest, GrantDecision>> = {
  public: {
    grant: { kind: "unchanged", public: true },
    revoke: { kind: "write", access: "restricted" },
    touch: { kind: "unchanged", public: true },
  },
  restricted: {
    grant: { kind: "write", access: "public" },
    revoke: { kind: "unchanged", public: false },
    touch: { kind: "refuse", error: "no_such_grant" },
  },
  password: {
    grant: { kind: "refuse", error: "password_protected" },
    revoke: { kind: "unchanged", public: false },
    touch: { kind: "refuse", error: "no_such_grant" },
  },
};

export function decideGrant(mode: AccessMode, request: GrantRequest): GrantDecision {
  return TABLE[mode][request];
}
