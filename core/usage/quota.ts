import { parseUsageScope, type UsageScopeKind } from "./scope";

/** Bytes each kind of counter may reach. Null is no limit. */
export type StorageQuotas = Record<UsageScopeKind, number | null>;

export const NO_QUOTAS: StorageQuotas = { project: null, workspace: null, anonymous: null };

const SETTINGS = {
  project: "STORAGE_QUOTA_PROJECT_BYTES",
  workspace: "STORAGE_QUOTA_WORKSPACE_BYTES",
  anonymous: "STORAGE_QUOTA_ANONYMOUS_BYTES",
} as const satisfies Record<UsageScopeKind, string>;

export type StorageQuotaEnv = Partial<Record<(typeof SETTINGS)[UsageScopeKind], string | undefined>>;

export function parseStorageQuotas(env: StorageQuotaEnv): StorageQuotas {
  const quota = (kind: UsageScopeKind) => parseBytes(SETTINGS[kind], env[SETTINGS[kind]]);
  return { project: quota("project"), workspace: quota("workspace"), anonymous: quota("anonymous") };
}

// `unknown`, because a number written in wrangler.toml arrives as one.
function parseBytes(setting: string, raw: unknown): number | null {
  if (raw === undefined) return null;
  const bytes = /^[1-9]\d*$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(bytes)) {
    throw new Error(`${setting} must be a whole number of bytes from 1 to ${Number.MAX_SAFE_INTEGER}, or unset for no limit`);
  }
  return bytes;
}

export type LimitedScope = { scope: string; kind: UsageScopeKind; limit: number };

export function limitedScopes(quotas: StorageQuotas, scopes: readonly string[]): LimitedScope[] {
  return scopes.flatMap((scope) => {
    const kind = parseUsageScope(scope)?.kind;
    const limit = kind ? quotas[kind] : null;
    return kind && limit !== null ? [{ scope, kind, limit }] : [];
  });
}

/** What an upload that has not begun may store. */
export interface ReservedRoom {
  usageScopes: string[];
  /** The most it may store. */
  bytes: number;
  /** Whether it stores exactly that. One that may store less only needs some room, and takes no more than is left. */
  exact: boolean;
}

const SUBJECT: Record<UsageScopeKind, string> = {
  project: "this project",
  workspace: "this workspace",
  anonymous: "anonymous uploads",
};

/** A write that would take a counter over its quota. Nothing was written. */
export class QuotaExceeded extends Error {
  constructor(readonly kind: UsageScopeKind) {
    super(`Storage quota exceeded for ${SUBJECT[kind]}`);
    this.name = "QuotaExceeded";
  }
}
