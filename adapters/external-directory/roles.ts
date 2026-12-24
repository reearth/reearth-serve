import type { Role } from "../../shared/api";

export const DIRECTORY_SERVICE = "serve";

const DIRECTORY_ROLE = {
  viewer: "reader",
  editor: "writer",
  admin: "maintainer",
  owner: "owner",
} as const satisfies Record<Role, string>;

export type DirectoryRole = (typeof DIRECTORY_ROLE)[Role];

export function toDirectoryRole(role: Role): DirectoryRole {
  return DIRECTORY_ROLE[role];
}

export function fromDirectoryRole(name: string): Role | null {
  const match = Object.entries(DIRECTORY_ROLE).find(([, directoryRole]) => directoryRole === name);
  return match ? (match[0] as Role) : null;
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  const PAIRS: [Role, DirectoryRole][] = [
    ["viewer", "reader"],
    ["editor", "writer"],
    ["admin", "maintainer"],
    ["owner", "owner"],
  ];

  test.each(PAIRS)("%s maps to %s and back", (serve, directory) => {
    expect(toDirectoryRole(serve)).toBe(directory);
    expect(fromDirectoryRole(directory)).toBe(serve);
  });

  test.each(["limited", "self", "viewer", "Owner", "constructor", ""])("%j has no Serve role", (name) => {
    expect(fromDirectoryRole(name)).toBeNull();
  });
}
