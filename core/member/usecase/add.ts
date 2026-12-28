import type { Member, Role } from "../../../shared/api";
import type { MemberAdmin } from "../repository";

export async function addMember(
  members: Pick<MemberAdmin, "insert">,
  workspaceId: string,
  userId: string,
  role: Role,
): Promise<Member | "already_exists"> {
  const now = Date.now();
  const member: Member = { workspaceId, userId, role, createdAt: now, updatedAt: now };
  return await members.insert(member) ? member : "already_exists";
}

if (import.meta.vitest) {
  const { test, expect, vi } = import.meta.vitest;

  test("addMember returns the new membership", async () => {
    const insert = vi.fn(async () => true);
    const member = await addMember({ insert }, "ws1", "user-2", "editor");
    expect(member).toMatchObject({ workspaceId: "ws1", userId: "user-2", role: "editor" });
    expect(insert).toHaveBeenCalledWith(member);
  });

  test("addMember reports a duplicate membership", async () => {
    const members = { insert: async () => false };
    expect(await addMember(members, "ws1", "user-2", "editor")).toBe("already_exists");
  });
}
