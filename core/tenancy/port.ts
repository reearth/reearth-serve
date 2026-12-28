import type { AuthUser, VerifiedCaller } from "../auth/types";
import type { Authorizer } from "../auth/authorizer";
import type { OnDecision } from "../auth/decision-log";
import type { WorkspaceAdmin, WorkspaceStore } from "../workspace/repository";
import type { MemberAdmin, MemberStore } from "../member/repository";

export interface Tenancy<C extends VerifiedCaller = VerifiedCaller> {
  /**
   * Throws `UnknownAccountError` when the directory has no user for a valid
   * token, and `TenancyUnavailableError` when it cannot be reached.
   *
   * With `readAhead`, memberships may be read before anything asks for them.
   * Leave it out while the request may still wait for its client: a membership
   * must not be older than the decision by more than the request's own reads.
   */
  enter: (caller: C | null, options?: { readAhead: boolean }) => Promise<{ user: AuthUser | null; scope: TenantScope }>;
}

export type TenantScope = {
  workspaces: WorkspaceStore;
  members: MemberStore;
  authorizer: Authorizer;
  admin: TenancyAdmin | null;
  onDecision?: OnDecision;
};

export type TenancyAdmin = {
  workspaces: WorkspaceAdmin;
  members: MemberAdmin;
};

export class TenancyUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TenancyUnavailableError";
  }
}

export class UnknownAccountError extends Error {
  constructor() {
    super("No directory user is linked to this identity");
    this.name = "UnknownAccountError";
  }
}
