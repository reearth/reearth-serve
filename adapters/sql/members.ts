import type { Page } from "../../core/page";
import type { Member } from "../../core/member/model";
import type { MemberAdmin, MemberChangeRefusal, MemberInsertRefusal, MemberStore } from "../../core/member/repository";
import type { Row, SqlClient, SqlValue } from "../../core/sql/port";
import { queryAll, queryFirst, rowToModel } from "./helpers";

// ?1 is the workspace, ?2 the member, ?3 the caller and ?4 the role that was read for the caller.
// ?5 is the role that was read for the member, or the new role in an addition.
export const CALLER_HAS_ROLE = "EXISTS (SELECT 1 FROM members WHERE workspace_id = ?1 AND user_id = ?3 AND role = ?4)";
const OTHER_OWNER = "EXISTS (SELECT 1 FROM members WHERE workspace_id = ?1 AND user_id <> ?2 AND role = 'owner')";
const ROLES_UNCHANGED = `workspace_id = ?1 AND user_id = ?2 AND role = ?5 AND ${CALLER_HAS_ROLE}`;
const CAN_LOSE_ROLE = `(role <> 'owner' OR ${OTHER_OWNER})`;

const pairOf = (member: Member, by: Member): SqlValue[] => [member.workspaceId, member.userId, by.userId, by.role];

export class SqlMemberStore implements MemberStore, MemberAdmin {
  constructor(private db: SqlClient, private callerId: string | null) {}

  async insert(member: Required<Member>, by: Member): Promise<"inserted" | MemberInsertRefusal> {
    const { rowsAffected } = await this.db.execute(
      `INSERT INTO members (workspace_id, user_id, role, created_at, updated_at)
         SELECT ?1, ?2, ?5, ?6, ?7 WHERE ${CALLER_HAS_ROLE}
         ON CONFLICT (workspace_id, user_id) DO NOTHING`,
      [...pairOf(member, by), member.role, member.createdAt, member.updatedAt],
    );
    if (rowsAffected) return "inserted";
    const current = await this.current(member, by);
    return current.caller_has_role && current.role ? "already_exists" : "changed";
  }

  async find(workspaceId: string, userId: string): Promise<Member | null> {
    const row = await queryFirst(
      this.db,
      "SELECT * FROM members WHERE workspace_id = ?1 AND user_id = ?2",
      [workspaceId, userId],
    );
    return row ? rowToModel<Member>(row) : null;
  }

  async list(workspaceId: string, { limit, cursor }: Page) {
    const after = cursor ? " AND (created_at, user_id) > (?, ?)" : "";
    const rows = await queryAll(this.db,
      `SELECT * FROM members WHERE workspace_id = ?${after} ORDER BY created_at, user_id LIMIT ?`,
      [workspaceId, ...(cursor ? [cursor.position, cursor.id] : []), limit + 1],
    );
    const members = rows.slice(0, limit).map(r => rowToModel<Required<Member>>(r));
    if (rows.length <= limit) return { members };
    const last = members[limit - 1];
    return { members, cursor: { position: last.createdAt, id: last.userId } };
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

  async remove(target: Member, by: Member): Promise<"removed" | MemberChangeRefusal> {
    const { rowsAffected } = await this.db.execute(
      `DELETE FROM members WHERE ${ROLES_UNCHANGED} AND ${CAN_LOSE_ROLE}`,
      [...pairOf(target, by), target.role],
    );
    return rowsAffected ? "removed" : this.refusal(target, by, null);
  }

  async updateRole(target: Member, role: Member["role"], by: Member): Promise<Member | MemberChangeRefusal> {
    const row = await queryFirst(
      this.db,
      `UPDATE members SET role = ?6, updated_at = ?7
       WHERE ${ROLES_UNCHANGED} AND (?6 = 'owner' OR ${CAN_LOSE_ROLE})
       RETURNING *`,
      [...pairOf(target, by), target.role, role, Date.now()],
    );
    return row ? rowToModel<Member>(row) : this.refusal(target, by, role);
  }

  private async refusal(target: Member, by: Member, newRole: Member["role"] | null): Promise<MemberChangeRefusal> {
    const current = await this.current(target, by);
    if (!current.caller_has_role) return "changed";
    if (!current.role) return "not_found";
    if (current.role !== target.role) return "changed";
    const losesOwner = target.role === "owner" && newRole !== "owner";
    return losesOwner && !current.other_owner ? "last_owner" : "changed";
  }

  /** What is true after a write that changed nothing, which can differ from what the write saw. */
  private async current(member: Member, by: Member): Promise<Row> {
    const { rows } = await this.db.execute(
      `SELECT ${CALLER_HAS_ROLE} AS caller_has_role, ${OTHER_OWNER} AS other_owner,
              (SELECT role FROM members WHERE workspace_id = ?1 AND user_id = ?2) AS role`,
      pairOf(member, by),
    );
    return rows[0];
  }
}
