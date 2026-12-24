import type { KeyValue } from "../../core/kv/port";
import type { Tenancy } from "../../core/tenancy/port";
import { DirectoryClient } from "./client";
import { DirectoryTenancy } from "./tenancy";

export { DirectoryClient, type ResourceCheck, type WorkspaceAlias } from "./client";
export { DIRECTORY_SERVICE, fromDirectoryRole, toDirectoryRole } from "./roles";

export function externalDirectoryTenancy(opts: { baseUrl: string; kv: KeyValue }): Tenancy {
  return new DirectoryTenancy({ client: new DirectoryClient(opts.baseUrl), kv: opts.kv });
}
