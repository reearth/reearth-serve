import type { KeyValue } from "../../core/kv/port";
import type { UserCaller } from "../../core/auth/types";
import type { Tenancy } from "../../core/tenancy/port";
import { DirectoryClient } from "./client";
import { DirectoryTenancy } from "./tenancy";

export { DirectoryClient, type ResourceCheck, type WorkspaceAlias } from "./client";
export { DIRECTORY_SERVICE, fromDirectoryRole, toDirectoryRole } from "./roles";

export function externalDirectoryTenancy(opts: { origin: string; issuer: string; kv: KeyValue }): Tenancy<UserCaller> {
  return new DirectoryTenancy({
    client: new DirectoryClient(opts.origin),
    kv: opts.kv,
    realm: { issuer: opts.issuer, origin: opts.origin },
  });
}
