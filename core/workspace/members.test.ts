import { expect, test } from "vitest";
import { siteFixture, token } from "../../adapters/memory/site-fixture";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { LocalTenancy } from "../../adapters/sql/tenancy";
import { createApp } from "../app";
import { SimpleAuthorizer } from "../auth/permissions";
import { admitOnly } from "../tenancy/admitted";
import { expectProblem, withDetail } from "../errors.testing";
import type { SqlClient } from "../sql/port";
import { withServiceClients } from "../tenancy/service-clients";
import type { Role } from "../../shared/api";

const MEMBERS = "/api/v1/workspaces/w/members";
const CHANGED = withDetail("The membership changed meanwhile. Try again.", 409, "concurrent_change");

type Step = () => Promise<unknown>;

/** Members are "1", "2" and so on, with the given roles. Each joined at the time of their number. */
async function setup(roles: Role[], authorizer = new SimpleAuthorizer()) {
  const db = createSqliteClient();
  await db.execute("INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('w', 'W', 0, 0)");
  await db.batch(roles.map((role, i) => ({
    sql: "INSERT INTO members (workspace_id, user_id, role, created_at, updated_at) VALUES ('w', ?1, ?2, ?3, ?3)",
    args: [String(i + 1), role, i + 1],
  })));

  let around: { before?: Step; after?: Step } = {};
  const sql: SqlClient = {
    batch: (statements) => db.batch(statements),
    async execute(text, args) {
      if (text.trimStart().startsWith("SELECT")) return db.execute(text, args);
      const { before, after } = around;
      around = {};
      await before?.();
      const result = await db.execute(text, args);
      await after?.();
      return result;
    },
  };
  /** Runs `before` and `after` around the next write to a membership. */
  const aroundNextWrite = (before: Step, after?: Step) => { around = { before, after }; };

  const tenancy = withServiceClients(new LocalTenancy(sql, authorizer), authorizer);
  const { deps } = await siteFixture({ deps: { tenancy } });
  const app = createApp(deps);
  const request = async (caller: number | null, method: string, path: string, body?: object) => app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(caller && { Authorization: `Bearer ${await token(String(caller))}` }),
    },
    body: body && JSON.stringify(body),
  });
  const change = (caller: number | null, target: number, method: string, role: Role = "editor") => {
    if (method === "POST") return request(caller, method, MEMBERS, { userId: String(target), role });
    return request(caller, method, `${MEMBERS}/${target}`, method === "PATCH" ? { role } : undefined);
  };
  const stored = async () => (await db.execute("SELECT * FROM members ORDER BY CAST(user_id AS INTEGER)")).rows
    .map((row) => ({
      workspaceId: row.workspace_id, userId: row.user_id, role: row.role, createdAt: row.created_at, updatedAt: row.updated_at,
    }));
  const find = async (user: number) => (await stored()).find((member) => member.userId === String(user));
  const remove = (user: number) => db.execute("DELETE FROM members WHERE user_id = ?1", [String(user)]);
  const add = (user: number, role: Role) => db.execute(
    "INSERT INTO members (workspace_id, user_id, role, created_at, updated_at) VALUES ('w', ?1, ?2, ?3, ?3)", [String(user), role, user],
  );
  return { db, request, change, stored, find, remove, add, aroundNextWrite, deps };
}

function concurrentSetup(roles: Role[]) {
  let release!: (allowed: boolean) => void;
  const bothAuthorized = new Promise<boolean>(resolve => { release = resolve; });
  let waiting = 0;
  return setup(roles, {
    check() {
      if (++waiting === 2) release(true);
      return bothAuthorized;
    },
  });
}

const twoOwnersAmong205 = Array.from({ length: 205 }, (_, i): Role => i === 0 || i === 204 ? "owner" : "editor");

test("an addition stores the person with the requested role in the workspace of the request", async () => {
  const { change, find } = await setup(["owner"]);
  for (const [user, role] of [[2, "admin"], [3, "editor"], [4, "viewer"], [5, "owner"]] as const) {
    const res = await change(1, user, "POST", role);
    expect(res.status).toBe(201);
    const member = await find(user);
    expect(member).toMatchObject({ workspaceId: "w", userId: String(user), role });
    expect(await res.json()).toEqual({ member });
  }
});

test("concurrent additions create one membership and return one conflict", async () => {
  const { change, find } = await concurrentSetup(["owner"]);
  const results = await Promise.all([change(1, 2, "POST", "owner"), change(1, 2, "POST", "editor")]);
  const [created, duplicate] = results.sort((a, b) => a.status - b.status);
  expect(created.status).toBe(201);
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual(withDetail("Member already exists", 409, "member_exists"));
  expect(await created.json()).toEqual({ member: await find(2) });
});

test.each(["POST", "DELETE", "PATCH"])("a database failure on %s returns a generic server error", async (method) => {
  const { change, db } = await setup(["owner", "editor"]);
  const target = method === "POST" ? 3 : 2;
  expect((await change(null, target, method)).status).toBe(401);
  const write = { POST: "INSERT", DELETE: "DELETE", PATCH: "UPDATE" }[method];
  await db.execute(`CREATE TRIGGER refuse BEFORE ${write} ON members BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  const res = await change(1, target, method, "viewer");
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({
    title: "Internal Server Error", status: 500, code: "internal_error", detail: "Internal server error.",
  });
});

test.each(["DELETE", "PATCH"])("%s accepts either owner among 205 members", async (method) => {
  for (const [caller, target] of [[1, 205], [205, 1]]) {
    const { change, find } = await setup(twoOwnersAmong205);
    const res = await change(caller, target, method);
    const member = await find(target);
    expect(res.status).toBe(method === "DELETE" ? 204 : 200);
    if (method === "DELETE") {
      expect(member).toBeUndefined();
    } else {
      expect(member).toMatchObject({ role: "editor", createdAt: target });
      expect(member?.updatedAt).toBeGreaterThan(target);
      expect(await res.json()).toEqual({ member });
    }
    expect((await find(caller))?.role).toBe("owner");
  }
});

test.each(["DELETE", "PATCH"])("%s checks sign-in, membership and the last owner", async (method) => {
  const { change } = await setup(["owner"]);
  expect((await change(null, 1, method)).status).toBe(401);
  const missing = await change(1, 2, method);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual(withDetail("Member not found"));
  const refused = await change(1, 1, method);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual(withDetail(
    method === "DELETE" ? "Cannot remove the last owner" : "Cannot demote the last owner", 409, "last_owner",
  ));
});

test.each(["DELETE", "PATCH"])("%s returns 404 if the member leaves before the write", async (method) => {
  const { change, find, remove, aroundNextWrite } = await setup(["owner", "editor"]);
  aroundNextWrite(() => remove(2));
  const res = await change(1, 2, method);
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual(withDetail("Member not found"));
  expect(await find(2)).toBeUndefined();
});

test.each<[string, number, Role, Role[]]>([
  ["DELETE", 2, "viewer", ["owner", "editor", "owner"]],
  ["PATCH", 2, "viewer", ["owner", "editor", "owner"]],
  ["PATCH", 2, "owner", ["owner", "editor", "owner"]],
  ["DELETE", 2, "viewer", ["admin", "editor"]],
  ["PATCH", 1, "owner", ["owner"]],
])("%s of member %i to %s among %j asks to try again if the member left and is back", async (method, target, role, roles) => {
  const { change, stored, remove, add, aroundNextWrite } = await setup(roles);
  const members = await stored();
  aroundNextWrite(() => remove(target), () => add(target, roles[target - 1]));
  const res = await change(1, target, method, role);
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual(CHANGED);
  expect(await stored()).toEqual(members);
});

test.each<[string, number, Role]>([
  ["POST", 2, "owner"],
  ["POST", 3, "editor"],
  ["POST", 4, "owner"],
  ["PATCH", 2, "owner"],
  ["PATCH", 1, "editor"],
  ["DELETE", 1, "editor"],
  ["DELETE", 2, "editor"],
])("an owner who was removed or demoted changes no membership by %s of member %i as %s", async (method, target, role) => {
  for (const loss of ["DELETE", "PATCH"]) {
    const { change, stored, aroundNextWrite } = await setup(["owner", "owner", "owner"]);
    let left: unknown;
    aroundNextWrite(async () => {
      expect((await change(1, 2, loss, "viewer")).ok).toBe(true);
      left = await stored();
    });
    const res = await change(2, target, method, role);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(CHANGED);
    expect(await stored()).toEqual(left);
  }
});

test.each(["DELETE", "PATCH"])("%s by an admin leaves a member alone who became an owner", async (method) => {
  const { change, find, aroundNextWrite } = await setup(["owner", "admin", "editor"]);
  aroundNextWrite(() => change(1, 3, "PATCH", "owner"));
  const res = await change(2, 3, method, "viewer");
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual(CHANGED);
  expect((await find(3))?.role).toBe("owner");
});

test.each(["DELETE", "PATCH"])("%s keeps an owner who became the last one, and names that only while it is true", async (method) => {
  for (const secondIsBack of [false, true]) {
    const { change, find, remove, add, aroundNextWrite } = await setup(["owner", "owner"]);
    aroundNextWrite(() => remove(2), secondIsBack ? () => add(2, "owner") : undefined);
    const res = await change(1, 1, method);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(secondIsBack ? CHANGED : expect.objectContaining({ code: "last_owner" }));
    expect((await find(1))?.role).toBe("owner");
  }
});

test("an addition asks to try again if the member was there and left", async () => {
  const { change, stored, remove, add, aroundNextWrite } = await setup(["owner"]);
  const members = await stored();
  aroundNextWrite(() => add(2, "viewer"), () => remove(2));
  const res = await change(1, 2, "POST");
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual(CHANGED);
  expect(await stored()).toEqual(members);
});

test("a deleted workspace gets no members", async () => {
  const { change, request, stored, aroundNextWrite } = await setup(["owner"]);
  aroundNextWrite(async () => {
    expect((await request(1, "DELETE", "/api/v1/workspaces/w")).status).toBe(204);
  });
  const res = await change(1, 2, "POST", "owner");
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual(CHANGED);
  expect(await stored()).toEqual([]);
});

test("the only owner can stay an owner", async () => {
  const { change, find } = await setup(["owner"]);
  const res = await change(1, 1, "PATCH", "owner");
  expect(res.status).toBe(200);
  const member = await find(1);
  expect(await res.json()).toEqual({ member });
  expect(member).toMatchObject({ role: "owner", createdAt: 1 });
  expect(member?.updatedAt).toBeGreaterThan(1);
});

test.each([
  ["DELETE", "DELETE"],
  ["PATCH", "PATCH"],
  ["DELETE", "PATCH"],
])("concurrent %s and %s leave one owner", async (first, second) => {
  for (const { targets, refusal } of [{ targets: [2, 1], refusal: "concurrent_change" }, { targets: [1, 2], refusal: "last_owner" }]) {
    const { change, stored } = await concurrentSetup(["owner", "owner"]);
    const results = await Promise.all([change(1, targets[0], first), change(2, targets[1], second)]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    const conflict = results.find(r => !r.ok)!;
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toHaveProperty("code", refusal);
    expect((await stored()).filter(m => m.role === "owner")).toHaveLength(1);
  }
});

test("a workspace is created together with its owner", async () => {
  const { db, request, stored } = await setup([]);
  const res = await request(1, "POST", "/api/v1/workspaces", { name: "New" });
  expect(res.status).toBe(201);
  const { workspace } = await res.json() as { workspace: { id: string; createdAt: number } };
  const { id, createdAt } = workspace;
  expect(workspace).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), name: "New", createdAt: expect.any(Number), updatedAt: createdAt });
  expect((await db.execute("SELECT * FROM workspaces WHERE id = ?1", [id])).rows)
    .toMatchObject([{ name: "New", created_at: createdAt, updated_at: createdAt }]);
  expect(await stored()).toEqual([{ workspaceId: id, userId: "1", role: "owner", createdAt, updatedAt: createdAt }]);
});

test("a workspace is not created when its owner cannot be stored", async () => {
  const { db, request } = await setup([]);
  await db.execute("CREATE TRIGGER refuse BEFORE INSERT ON members BEGIN SELECT RAISE(ABORT, 'write failed'); END");
  expect((await request(1, "POST", "/api/v1/workspaces", { name: "New" })).status).toBe(500);
  expect((await db.execute("SELECT id FROM workspaces")).rows).toEqual([{ id: "w" }]);
});

test.each(["POST", "PATCH", "DELETE"])("an admin cannot grant or change an owner role with %s", async (method) => {
  const { change } = await setup(["admin", "owner"]);
  const res = await change(1, method === "POST" ? 3 : 2, method, "owner");
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ code: "permission_denied", status: res.status });
});

type MemberPage = { members: { userId: string }[]; cursor?: string };

test.each([1, 7, 200, undefined])("members with the same joining time appear once at limit %s", async (limit) => {
  const { db, request } = await setup(twoOwnersAmong205);
  await db.execute("UPDATE members SET created_at = 1");
  await db.execute("CREATE INDEX by_time ON members(workspace_id, created_at)");
  const expected = Array.from({ length: 205 }, (_, i) => String(i + 1)).sort();
  const params = new URLSearchParams();
  if (limit) params.set("limit", String(limit));
  for (let i = 0; i < expected.length; i += limit ?? 200) {
    const res = await request(1, "GET", MEMBERS + "?" + params);
    expect(res.status).toBe(200);
    const { members, cursor } = await res.json() as MemberPage;
    const ids = expected.slice(i, i + (limit ?? 200));
    expect(members.map(m => m.userId)).toEqual(ids);
    if (i + ids.length === expected.length) expect(cursor).toBeUndefined();
    else {
      expect(cursor).toBe(btoa("1:" + ids.at(-1)));
      params.set("cursor", cursor!);
    }
  }
});

test("member cursors preserve empty IDs, whitespace and Unicode in joining order", async () => {
  const { db, request } = await setup(["owner"]);
  const rows = [
    [1, ""], [1, " a "], [1, "0\nx"], [1, "é"], [1, "🌍".repeat(255)], [2, "字".repeat(300)], [3, "1"],
  ] as const;
  for (const [joined, id] of rows.slice(0, -1)) {
    await db.execute("INSERT INTO members (workspace_id, user_id, role, created_at, updated_at) VALUES ('w', ?1, 'viewer', ?2, 0)", [id, joined]);
  }
  await db.execute("UPDATE members SET created_at = 3 WHERE user_id = '1'");
  const params = new URLSearchParams({ limit: "1" });
  for (const [i, [joined, id]] of rows.entries()) {
    const res = await request(1, "GET", MEMBERS + "?" + params);
    expect(res.status).toBe(200);
    const page = await res.json() as MemberPage;
    expect(page.members.map(m => m.userId)).toEqual([id]);
    if (i === rows.length - 1) expect(page.cursor).toBeUndefined();
    else {
      expect(page.cursor).toBe(Buffer.from(`${joined}:${id}`).toString("base64"));
      params.set("cursor", page.cursor!);
    }
  }
});

test("member pages check access again and respect admitted workspaces", async () => {
  const { request, remove, deps, db } = await setup(["owner", "viewer", "editor"]);
  await db.execute("INSERT INTO members (workspace_id, user_id, role, created_at, updated_at) VALUES ('other', '2', 'owner', 1, 1)");
  const first = await request(2, "GET", MEMBERS + "?limit=1");
  const { cursor } = await first.json() as MemberPage;
  expect(cursor).toBeTruthy();
  const next = MEMBERS + "?" + new URLSearchParams({ limit: "1", cursor: cursor! });
  const headers = { Authorization: "Bearer " + await token("2") };
  const admitted = (id: string) => createApp({ ...deps, tenancy: admitOnly(deps.tenancy, new Set([id])) });
  expect(await (await admitted("w").request(next, { headers })).json()).toMatchObject({ members: [{ userId: "2", workspaceId: "w" }] });
  expect((await admitted("other").request(next, { headers })).status).toBe(404);
  await remove(2);
  for (const path of [MEMBERS, next]) {
    const hidden = await request(2, "GET", path);
    const absent = await request(2, "GET", path.replace("/w/", "/missing/"));
    expect([hidden.status, absent.status]).toEqual([404, 404]);
    expect(await hidden.text()).toBe(await absent.text());
    await expectProblem(await request(null, "GET", path), 401, "authentication_required");
  }
});

test("invalid member page parameters identify the field", async () => {
  const { request } = await setup(["owner"]);
  await expectProblem(await request(null, "GET", MEMBERS + "?cursor=!"), 401, "authentication_required");
  const invalid = {
    limit: ["", "abc", "0", "-1", "-5", "-100", "-101", "1.9", "1e2", "0x10", "+5", " 5", "05", "5abc", "9".repeat(20), "201"],
    cursor: ["", "!", btoa("1:\xff"), btoa("1"), btoa("-1:a"), btoa("1.5:a"), btoa("9007199254740992:a")],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) {
      const path = MEMBERS + "?" + new URLSearchParams({ [field]: value });
      await expectProblem(await request(1, "GET", path), 400, "invalid_request", field);
    }
    await expectProblem(await request(1, "GET", MEMBERS + `?${field}=1&${field}=2`), 400, "invalid_request", field);
  }
});
