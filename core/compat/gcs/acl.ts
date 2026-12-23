import type { ObjectAccess } from "../model";

export type AclParse = { ok: true; access: ObjectAccess | null } | { ok: false; message: string };

const NONE: AclParse = { ok: true, access: null };
const PUBLIC: AclParse = { ok: true, access: "public" };
const RESTRICTED: AclParse = { ok: true, access: "restricted" };

const PREDEFINED: Record<string, ObjectAccess> = {
  publicRead: "public",
  private: "restricted",
  projectPrivate: "restricted",
  bucketOwnerRead: "restricted",
  bucketOwnerFullControl: "restricted",
};

const X_GOOG_ACL: Record<string, ObjectAccess> = {
  "public-read": "public",
  private: "restricted",
  "project-private": "restricted",
  "bucket-owner-read": "restricted",
  "bucket-owner-full-control": "restricted",
};

const refuse = (message: string): AclParse => ({ ok: false, message });

function fromTable(table: Record<string, ObjectAccess>, value: string | null, name: string): AclParse {
  if (value === null) return NONE;
  const access = Object.hasOwn(table, value) ? table[value] : undefined;
  return access ? { ok: true, access } : refuse(`Unsupported ${name}: ${value}.`);
}

export function predefinedAclOf(value: string | null): AclParse {
  return fromTable(PREDEFINED, value, "predefinedAcl");
}

export function xGoogAclOf(value: string | null): AclParse {
  return fromTable(X_GOOG_ACL, value === null ? null : value.trim().toLowerCase(), "x-goog-acl");
}

export function resourceAclOf(value: unknown): AclParse {
  if (value === undefined || value === null) return NONE;
  if (!Array.isArray(value)) return refuse("The object's acl must be a list.");
  for (const entry of value) {
    const { entity, role } = (entry ?? {}) as { entity?: unknown; role?: unknown };
    if (entity !== "allUsers" || role !== "READER") {
      return refuse(`Unsupported acl entry: ${JSON.stringify({ entity, role })}.`);
    }
  }
  return value.length > 0 ? PUBLIC : RESTRICTED;
}

export function combineAcl(a: AclParse, b: AclParse): AclParse {
  if (!a.ok) return a;
  if (!b.ok) return b;
  if (a.access === null) return b;
  if (b.access === null || a.access === b.access) return a;
  return refuse("predefinedAcl and the object's acl disagree.");
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test.each([
    [null, null], ["publicRead", "public"], ["private", "restricted"], ["projectPrivate", "restricted"],
    ["bucketOwnerRead", "restricted"], ["bucketOwnerFullControl", "restricted"],
  ])("predefinedAcl %s reads as %s", (value, access) => {
    expect(predefinedAclOf(value)).toEqual({ ok: true, access });
  });

  test.each(["authenticatedRead", "publicReadWrite", "public-read", "toString", "constructor", ""])("predefinedAcl %j is refused", (value) => {
    expect(predefinedAclOf(value).ok).toBe(false);
  });

  test.each([
    [null, null], ["public-read", "public"], ["Public-Read", "public"], ["private", "restricted"],
    ["project-private", "restricted"], ["bucket-owner-read", "restricted"], ["bucket-owner-full-control", "restricted"],
  ])("x-goog-acl %s reads as %s", (value, access) => {
    expect(xGoogAclOf(value)).toEqual({ ok: true, access });
  });

  test.each(["authenticated-read", "public-read-write", "publicRead", "__proto__"])("x-goog-acl %j is refused", (value) => {
    expect(xGoogAclOf(value).ok).toBe(false);
  });

  test("a resource acl of allUsers READER is public, an empty one restricted, an absent one the default", () => {
    expect(resourceAclOf([{ entity: "allUsers", role: "READER" }])).toEqual(PUBLIC);
    expect(resourceAclOf([])).toEqual(RESTRICTED);
    expect(resourceAclOf(undefined)).toEqual(NONE);
  });

  test.each([
    [[{ entity: "allAuthenticatedUsers", role: "READER" }]],
    [[{ entity: "allUsers", role: "OWNER" }]],
    [[{ entity: "allUsers", role: "READER" }, { entity: "project-owners-1", role: "OWNER" }]],
    [[{ entity: "user-a@example.com", role: "READER" }]],
    [[null]],
    ["allUsers"],
    [{ entity: "allUsers", role: "READER" }],
  ])("a resource acl %j is refused", (value) => {
    expect(resourceAclOf(value).ok).toBe(false);
  });

  test("two forms that agree, or one absent, combine; two that disagree are refused", () => {
    expect(combineAcl(PUBLIC, NONE)).toEqual(PUBLIC);
    expect(combineAcl(NONE, RESTRICTED)).toEqual(RESTRICTED);
    expect(combineAcl(PUBLIC, PUBLIC)).toEqual(PUBLIC);
    expect(combineAcl(PUBLIC, RESTRICTED).ok).toBe(false);
    expect(combineAcl(refuse("x"), PUBLIC)).toEqual(refuse("x"));
  });
}
