import type { Member } from "../../core/member/model";
import type { MemberAdmin, MemberChangeRefusal, MemberStore } from "../../core/member/repository";
import type { SqlClient } from "../../core/sql/port";
import { queryAll, queryFirst, rowToModel } from "./helpers";

const MEMBER_LIST_LIMIT = 200;

const CAN_LOSE_ROLE = `role <> 'owner' OR EXISTS (
  SELECT 1 FROM members WHERE workspace_id = ?1 AND user_id <> ?2 AND role = 'owner'
)`;

export class SqlMemberStore implements MemberStore, MemberAdmin {
  constructor(private db: SqlClient, private callerId: string | null) {}

  async insert(member: Required<Member>): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(
      `INSERT INTO members (workspace_id, user_id, role, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (workspace_id, user_id) DO NOTHING`,
      [member.workspaceId, member.userId, member.role, member.createdAt, member.updatedAt],
    );
    return rowsAffected > 0;
  }

  async find(workspaceId: string, userId: string): Promise<Member | null> {
    const row = await queryFirst(
      this.db,
      "SELECT * FROM members WHERE workspace_id = ?1 AND user_id = ?2",
      [workspaceId, userId],
    );
    return row ? rowToModel<Member>(row) : null;
  }

  async list(workspaceId: string): Promise<Member[]> {
    const rows = await queryAll(
      this.db,
      "SELECT * FROM members WHERE workspace_id = ?1 ORDER BY created_at LIMIT ?2",
      [workspaceId, MEMBER_LIST_LIMIT],
    );
    return rows.map((r) => rowToModel<Member>(r));
  }

  async listForCaller(): Promise<Member[]> {
    if (this.callerId === null) return [];
    const rows = await queryAll(
      this.db,
      "SELECT * FROM members WHERE user_id = ?1 ORDER BY created_at",
      [this.callerId],
    );
    return rows.map((r) => rowToModel<Member>(r));
  }

  async remove(workspaceId: string, userId: string): Promise<"removed" | MemberChangeRefusal> {
    const { rowsAffected } = await this.db.execute(
      `DELETE FROM members WHERE workspace_id = ?1 AND user_id = ?2 AND (${CAN_LOSE_ROLE})`,
      [workspaceId, userId],
    );
    return rowsAffected ? "removed" : this.refusal(workspaceId, userId);
  }

  async updateRole(workspaceId: string, userId: string, role: Member["role"]): Promise<Member | MemberChangeRefusal> {
    const row = await queryFirst(
      this.db,
      `UPDATE members SET role = ?3, updated_at = ?4
       WHERE workspace_id = ?1 AND user_id = ?2 AND (?3 = 'owner' OR ${CAN_LOSE_ROLE})
       RETURNING *`,
      [workspaceId, userId, role, Date.now()],
    );
    return row ? rowToModel<Member>(row) : this.refusal(workspaceId, userId);
  }

  private async refusal(workspaceId: string, userId: string): Promise<MemberChangeRefusal> {
    return await this.find(workspaceId, userId) ? "last_owner" : "not_found";
  }
}
