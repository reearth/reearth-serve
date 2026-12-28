import type { Member } from "./model";

export interface MemberStore {
  find(workspaceId: string, userId: string): Promise<Member | null>;
  list(workspaceId: string): Promise<Member[]>;
  listForCaller(): Promise<Member[]>;
}

export type MemberChangeRefusal = "not_found" | "last_owner";

export interface MemberAdmin {
  find(workspaceId: string, userId: string): Promise<Member | null>;
  list(workspaceId: string): Promise<Member[]>;
  insert(member: Required<Member>): Promise<boolean>;
  remove(workspaceId: string, userId: string): Promise<"removed" | MemberChangeRefusal>;
  updateRole(workspaceId: string, userId: string, role: Member["role"]): Promise<Member | MemberChangeRefusal>;
}
