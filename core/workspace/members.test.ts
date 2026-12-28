import { expect, onTestFinished, test, vi } from "vitest";
import { siteFixture, token } from "../../adapters/memory/site-fixture";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { SqlMemberStore } from "../../adapters/sql/members";
import { SqlWorkspaceStore } from "../../adapters/sql/stores";
import { LocalTenancy } from "../../adapters/sql/tenancy";
import { createApp } from "../app";
import { SimpleAuthorizer } from "../auth/permissions";
import { withServiceClients } from "../tenancy/service-clients";
import type { Role } from "../../shared/api";

async function setup(count: number, authorizer = new SimpleAuthorizer()) {
  const db = createSqliteClient();
  const members = new SqlMemberStore(db, null);
  await new SqlWorkspaceStore(db).save({ id: "w", name: "W", createdAt: 0, updatedAt: 0 });
  for (let i = 1; i <= count; i++) {
    const role = i === 1 || i === count ? "owner" : "editor";
    await members.insert({ workspaceId: "w", userId: String(i), role, createdAt: i, updatedAt: i });
  }
  const tenancy = withServiceClients(new LocalTenancy(db, authorizer), authorizer);
  const { deps } = await siteFixture({ deps: { tenancy } });
  const app = createApp(deps);
  const change = async (caller: number | null, target: number, method: string, role: Role = "editor") => {
    const path = "/api/v1/workspaces/w/members";
    const body = method === "POST" ? { userId: String(target), role } : { role };
    return app.request(method === "POST" ? path : `${path}/${target}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(caller && { Authorization: `Bearer ${await token(String(caller))}` }),
      },
      body: method === "DELETE" ? undefined : JSON.stringify(body),
    });
  };
  return { members, change, db };
}

function concurrentSetup(count: number) {
  let release!: (allowed: boolean) => void;
  const bothAuthorized = new Promise<boolean>(resolve => { release = resolve; });
  let waiting = 0;
  return setup(count, {
    check() {
      if (++waiting === 2) release(true);
      return bothAuthorized;
    },
  });
}

test("concurrent additions create one membership and return one conflict", async () => {
  const { change, members } = await concurrentSetup(1);
  const results = await Promise.all([change(1, 2, "POST", "owner"), change(1, 2, "POST", "editor")]);
  const [created, duplicate] = results.sort((a, b) => a.status - b.status);
  expect(created.status).toBe(201);
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ error: "Member already exists" });
  expect(await created.json()).toEqual({ member: await members.find("w", "2") });
});

test("a database failure when adding a member returns a generic server error", async () => {
  const { change, db } = await setup(1);
  expect((await change(null, 2, "POST")).status).toBe(401);
  await db.execute("CREATE TRIGGER refuse BEFORE INSERT ON members BEGIN SELECT RAISE(ABORT, 'insert failed'); END");
  const res = await change(1, 2, "POST");
  expect(res.status).toBe(500);
  expect(await res.text()).toBe("Internal Server Error");
});

test.each(["DELETE", "PATCH"])("%s accepts either owner among 205 members", async (method) => {
  for (const [caller, target] of [[1, 205], [205, 1]]) {
    const { members, change } = await setup(205);
    const res = await change(caller, target, method);
    const member = await members.find("w", String(target));
    expect(res.status).toBe(method === "DELETE" ? 204 : 200);
    if (method === "DELETE") {
      expect(member).toBeNull();
    } else {
      expect(member).toMatchObject({ role: "editor", createdAt: target, updatedAt: expect.any(Number) });
      expect(member?.updatedAt).toBeGreaterThan(target);
      expect(await res.json()).toEqual({ member });
    }
    expect((await members.find("w", String(caller)))?.role).toBe("owner");
  }
});

test.each(["DELETE", "PATCH"])("%s checks sign-in, membership and the last owner", async (method) => {
  const { change } = await setup(1);
  expect((await change(null, 1, method)).status).toBe(401);
  const missing = await change(1, 2, method);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: "Member not found" });
  const refused = await change(1, 1, method);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({
    error: method === "DELETE" ? "Cannot remove the last owner" : "Cannot demote the last owner",
  });
});

test.each(["DELETE", "PATCH"])("%s returns 404 if the member leaves before the write", async (method) => {
  const { members, change } = await setup(2);
  const find = SqlMemberStore.prototype.find;
  const lookup = vi.spyOn(SqlMemberStore.prototype, "find").mockImplementation(async function (this: SqlMemberStore, id, user) {
    const target = await find.call(this, id, user);
    if (user === "2" && target) await members.remove(id, user);
    return target;
  });
  onTestFinished(() => { lookup.mockRestore(); });

  const res = await change(1, 2, method);
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: "Member not found" });
  expect(await members.find("w", "2")).toBeNull();
});

test("the only owner can stay an owner", async () => {
  const { change } = await setup(1);
  const res = await change(1, 1, "PATCH", "owner");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ member: { role: "owner" } });
});

test.each([
  ["DELETE", "DELETE"],
  ["PATCH", "PATCH"],
  ["DELETE", "PATCH"],
])("concurrent %s and %s leave one owner", async (first, second) => {
  const { change, members } = await concurrentSetup(2);
  const results = await Promise.all([change(1, 2, first), change(2, 1, second)]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(results.find(r => !r.ok)?.status).toBe(400);
  expect((await members.list("w")).filter(m => m.role === "owner")).toHaveLength(1);
});
