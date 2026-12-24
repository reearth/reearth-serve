import { readFileSync } from "node:fs";
import { z } from "zod";

const person = z.strictObject({ id: z.string().min(1), token: z.string().min(1) });
const tokenOnly = z.strictObject({ token: z.string().min(1) });

const loopbackOrigin = z.string().refine((value) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  return url?.origin === value && ["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}, "must be an origin on localhost, 127.0.0.1 or [::1]");

/** What a directory seeds before the contract suite runs. `docs/external-directory/README.md` describes each field. */
export const directoryFixtureSchema = z.strictObject({
  origin: loopbackOrigin,
  workspace: z.strictObject({ id: z.string().min(1), alias: z.string().min(1) }),
  members: z.strictObject({ owner: person, admin: person, editor: person, viewer: person }),
  viewerWithPlatformRole: person,
  memberOutsideContract: person,
  removedMember: person,
  deactivated: z.strictObject({ workspaceId: z.string().min(1), member: person }),
  outsider: person.extend({ workspaceId: z.string().min(1) }),
  disabled: tokenOnly,
  unknown: tokenOnly,
  invalid: z.strictObject({
    badSignature: z.string().min(1),
    wrongIssuer: z.string().min(1),
    wrongAudience: z.string().min(1),
    expired: z.string().min(1),
  }),
});

export type DirectoryFixture = z.infer<typeof directoryFixtureSchema>;

export function loadDirectoryFixture(): DirectoryFixture {
  const path = process.env.E2E_DIRECTORY_FIXTURE;
  if (!path) throw new Error("Set E2E_DIRECTORY_FIXTURE to the fixture file of the directory under test");
  return directoryFixtureSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}
