import { expect, test } from "vitest";
import { protect } from "../../../adapters/memory/fixture";
import type { BucketName, ObjectKey } from "../model";
import { accessToken, bearer, compatFixture, keyFor, onApi, type Fixture } from "../../../adapters/memory/compat-fixture";

const KEY = "assets/ab/p.txt";
const ACL = `/storage/v1/b/media/o/${encodeURIComponent(KEY)}/acl`;
const MODES = ["public", "restricted", "password"] as const;
const CALLERS = ["editor", "viewer", "editor of another bucket", "anonymous"] as const;
const REQUESTS: [string, string, unknown?][] = [
  ["PUT", `${ACL}/allUsers`, { entity: "allUsers", role: "READER" }],
  ["POST", ACL, { entity: "allUsers", role: "READER" }],
  ["PATCH", `${ACL}/allUsers`, { role: "READER" }],
  ["DELETE", `${ACL}/allUsers`],
  ["PUT", `${ACL}/allAuthenticatedUsers`, { role: "READER" }],
  ["PUT", `${ACL}/allUsers`, { entity: "allUsers", role: "OWNER" }],
  ["PUT", `${ACL}/allUsers?generation=1`, { entity: "allUsers", role: "READER" }],
];

async function seeded(mode: (typeof MODES)[number]) {
  const f = await compatFixture();
  const editor = bearer(await accessToken(f, await keyFor(f, "editor")));
  const put = await onApi(f, `/media/${KEY}`, { method: "PUT", headers: { ...editor, "Content-Length": "3" }, body: "abc" });
  expect(put.status).toBe(200);
  const binding = await f.compat.findBinding("media" as BucketName, KEY as ObjectKey);
  const id = binding?.kind === "object" ? binding.assetId : "";
  if (mode === "password") await protect(f.metadata, id, "pw");
  else await f.metadata.setProtection(id, { access: mode });
  return { f, id };
}

async function credential(f: Fixture, caller: (typeof CALLERS)[number]): Promise<Record<string, string>> {
  if (caller === "anonymous") return {};
  const role = caller === "viewer" ? "viewer" : "editor";
  return bearer(await accessToken(f, await keyFor(f, role, caller === "editor of another bucket" ? "other" : "media")));
}

const snapshot = async (f: Fixture, id: string) => ({
  access: (await f.metadata.find(id))?.access,
  protection: await f.metadata.findProtection(id),
});

const cases = MODES.flatMap((mode) => CALLERS.flatMap((caller) => REQUESTS.map(([method, path, body]) => ({ mode, caller, method, path, body }))));

test.each(cases)("$mode, $caller, $method $path: only an editor moves it, only between public and restricted, never off a password", async ({ mode, caller, method, path, body }) => {
  const { f, id } = await seeded(mode);
  const before = await snapshot(f, id);
  const res = await onApi(f, path, {
    method,
    headers: { ...(await credential(f, caller)), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const after = await snapshot(f, id);
  if (caller === "anonymous") expect(res.status).toBe(401);
  if (caller === "viewer" && method !== "GET") expect(res.status).toBe(403);
  if (caller === "editor of another bucket") expect(res.status).toBe(404);
  if (mode === "password" || caller !== "editor" || res.status >= 300) {
    expect(after).toEqual(before);
    return;
  }
  expect(["public", "restricted"]).toContain(after.access);
  expect(after.protection).toBeNull();
});
