import type { Cursor, Page } from "../page";
import type { Member } from "./model";

export interface MemberStore {
  find(workspaceId: string, userId: string): Promise<Member | null>;
  list(workspaceId: string, page: Page): Promise<{ members: Member[]; cursor?: Cursor }>;
  listForCaller(): Promise<Member[]>;
}

export type MemberInsertRefusal = "already_exists" | "changed";
export type MemberChangeRefusal = "not_found" | "last_owner" | "changed";

/**
 * `by` is the membership of the caller. Every write requires that its role is
 * still the stored one. `remove` and `updateRole` require the same of `target`,
 * and that another owner remains when an owner is removed or loses the role.
 * When nothing was written, the answer describes the memberships at that moment.
 * `changed` means that they changed in between: read them again.
 */
export interface MemberAdmin {
  find(workspaceId: string, userId: string): Promise<Member | null>;
  insert(member: Required<Member>, by: Member): Promise<"inserted" | MemberInsertRefusal>;
  remove(target: Member, by: Member): Promise<"removed" | MemberChangeRefusal>;
  updateRole(target: Member, role: Member["role"], by: Member): Promise<Member | MemberChangeRefusal>;
}
