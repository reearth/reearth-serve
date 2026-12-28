import type { Member, Role } from "../../../shared/api";
import type { MemberAdmin, MemberInsertRefusal } from "../repository";

export async function addMember(
  members: MemberAdmin,
  by: Member,
  userId: string,
  role: Role,
): Promise<Member | MemberInsertRefusal> {
  const now = Date.now();
  const member = { workspaceId: by.workspaceId, userId, role, createdAt: now, updatedAt: now };
  const result = await members.insert(member, by);
  return result === "inserted" ? member : result;
}
