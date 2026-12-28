import type { Member } from "./model";

export interface MemberStore {
  find(workspaceId: string, userId: string): Promise<Member | null>;
  list(workspaceId: string): Promise<Member[]>;
  listForCaller(): Promise<Member[]>;
}

export type MemberInsertRefusal = "already_exists" | "changed";
export type MemberChangeRefusal = "not_found" | "last_owner" | "changed";

/**
 * `by` is the membership of the caller. A write happens only while the roles in
 * `by` and `target` are still the stored ones, and answers `changed` otherwise.
 */
export interface MemberAdmin {
  find(workspaceId: string, userId: string): Promise<Member | null>;
  insert(member: Required<Member>, by: Member): Promise<"inserted" | MemberInsertRefusal>;
  remove(target: Member, by: Member): Promise<"removed" | MemberChangeRefusal>;
  updateRole(target: Member, role: Member["role"], by: Member): Promise<Member | MemberChangeRefusal>;
}
