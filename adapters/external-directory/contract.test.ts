import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { BearerCredential } from "../../core/auth/types";
import { policyEntries } from "../../core/auth/permissions";
import { roleSchema } from "../../shared/api";
import { DirectoryClient, type WorkspaceAlias } from "./client";
import { DIRECTORY_SERVICE, toDirectoryRole } from "./roles";
import { buildSnapshot } from "./session";

const read = (name: string) => readFile(new URL(`../../docs/external-directory/${name}`, import.meta.url), "utf8");
const credential = new BearerCredential("t");
const answering = (body: string) => new DirectoryClient("https://directory.example.test", async () => new Response(body));

describe("docs/external-directory", () => {
  test("policy.json names the service, every role and the lowest role of every action", async () => {
    const lowestRole: Record<string, Record<string, string>> = {};
    for (const { kind, action, minimum } of policyEntries()) (lowestRole[kind] ??= {})[action] = toDirectoryRole(minimum);
    expect(JSON.parse(await read("policy.json"))).toEqual({
      service: DIRECTORY_SERVICE,
      roles: Object.fromEntries(roleSchema.options.map((role) => [role, toDirectoryRole(role)])),
      lowestRole,
    });
  });

  test("Serve reads the published example answers", async () => {
    const me = await answering(await read("examples/me.json")).me(credential);
    expect(me).toBe("u_7f3k2m");

    const snapshot = buildSnapshot(me, await answering(await read("examples/workspaces.json")).workspacesOf(credential, me));
    expect([...snapshot.keys()]).toEqual(["w_4d9x1p"]);
    expect([...(snapshot.get("w_4d9x1p")?.members.values() ?? [])].map(({ userId, role }) => [userId, role])).toEqual([
      ["u_7f3k2m", "owner"], ["u_2b8c5n", "admin"], ["u_9h6j4q", "editor"], ["u_1v5t8z", "viewer"],
    ]);

    const check = { kind: "workspace", action: "read", workspaceAlias: "mapping-team" as WorkspaceAlias } as const;
    expect(await answering(await read("examples/check-allowed.json")).checkPermission(credential, check)).toBe(true);
    expect(await answering(await read("examples/check-denied.json")).checkPermission(credential, check)).toBe(false);
  });
});
