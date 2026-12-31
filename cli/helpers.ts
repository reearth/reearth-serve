import { randomUUID } from "node:crypto";
import {
  accessSync, constants, createWriteStream, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync,
  type BigIntStats,
} from "node:fs";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { z } from "zod";
import type { AssetMetadata, AssetVersion, FileEntry, Job, StorageUsage } from "../shared/api";
import { loadConfig, loadCredentials, loadStoredCredentials, loadOrCreateSessionId, loadSessionId, saveSessionId } from "./config";
import { refreshAccessToken } from "./auth";

// --- Output helpers ---

export function output(data: unknown, json: boolean) {
  if (json) {
    console.log(JSON.stringify(data, null, 2));
  } else if (typeof data === "string") {
    console.log(data);
  } else {
    console.log(data);
  }
}

export function formatTimestamp(at: number | undefined): string {
  if (at === undefined || !Number.isFinite(at)) return "unknown";
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? `${at} milliseconds` : date.toISOString();
}

export function formatExpiry(at: number | null | undefined): string {
  if (at == null || at <= 0) return "never";
  return formatTimestamp(at);
}

export function formatAsset(asset: AssetMetadata): string {
  const lines = [
    `ID:           ${asset.id}`,
    `Filename:     ${asset.filename}`,
    `Content-Type: ${asset.contentType}`,
    `Size:         ${formatBytes(asset.size)}`,
    `Created:      ${formatTimestamp(asset.createdAt)}`,
    `Expires:      ${formatExpiry(asset.expiresAt)}`,
  ];
  if (asset.contentEncoding) lines.push(`Encoding:     ${asset.contentEncoding}`);
  if (asset.originalSize) lines.push(`Original:     ${formatBytes(asset.originalSize)}`);
  if (asset.type) lines.push(`Type:         ${asset.type}`);
  if (asset.status) lines.push(`Status:       ${asset.status}`);
  if (asset.archiveFormat) lines.push(`Archive:      ${asset.archiveFormat}`);
  if (asset.fileCount) lines.push(`Files:        ${asset.fileCount}`);
  if (asset.jobId) lines.push(`Job:          ${asset.jobId}`);
  // Hosting switches (ADR-013). Both are server-side defaults when absent, so
  // they are only printed when the server actually reports them.
  if (asset.access) lines.push(`Access:       ${asset.access}`);
  if (asset.spa !== undefined) lines.push(`SPA:          ${asset.spa ? "on" : "off"}`);
  return lines.join("\n");
}

export function formatVersion(v: AssetVersion): string {
  const lines = [
    `ID:           ${v.id}`,
    `Asset:        ${v.assetId}`,
    `Version:      ${v.version}`,
    `Filename:     ${v.filename}`,
    `Content-Type: ${v.contentType}`,
    `Size:         ${formatBytes(v.size)}`,
    `Created:      ${formatTimestamp(v.createdAt)}`,
  ];
  if (v.contentEncoding) lines.push(`Encoding:     ${v.contentEncoding}`);
  if (v.originalSize) lines.push(`Original:     ${formatBytes(v.originalSize)}`);
  if (v.type) lines.push(`Type:         ${v.type}`);
  if (v.status) lines.push(`Status:       ${v.status}`);
  if (v.archiveFormat) lines.push(`Archive:      ${v.archiveFormat}`);
  if (v.fileCount) lines.push(`Files:        ${v.fileCount}`);
  if (v.jobId) lines.push(`Job:          ${v.jobId}`);
  if (v.userMeta) lines.push(`User Meta:    ${JSON.stringify(v.userMeta)}`);
  lines.push(...formatHosting(v.hosting));
  return lines.join("\n");
}

/**
 * The `_headers` / `_redirects` summary (ADR-013 C3).
 *
 * Counts, then every warning on its own line: a rule the author wrote and the
 * parser refused is invisible on the site itself, so the only place it can be
 * noticed is here and in the API response this reads.
 */
function formatHosting(hosting: AssetVersion["hosting"]): string[] {
  if (!hosting) return [];
  const counts = `${hosting.headers.length} header rule(s), ${hosting.redirects.length} redirect rule(s)`;
  const lines = [`Hosting:      ${counts}`];
  for (const warning of hosting.warnings) lines.push(`  warning:    ${warning}`);
  return lines;
}

/** Empty unless the job completed without some of its files. */
export function lostFiles(job: Job): string {
  if (job.failedFiles) return `, without ${job.failedFiles} of ${job.totalFiles ?? "its"} files`;
  // A job that completed before the number was recorded. Its error may also be that of an earlier run.
  const [, failed, total] = (job.status === "completed" && /^(\d+) of (\d+) entries failed to extract/.exec(job.error ?? "")) || [];
  return failed ? `, without ${failed} of ${total} files` : "";
}

export function formatJob(job: Job): string {
  const lines = [
    `ID:        ${job.id}`,
    `Asset:     ${job.assetId}`,
    `Type:      ${job.type}`,
    `Status:    ${job.status}${lostFiles(job)}`,
    `Updated:   ${formatTimestamp(job.updatedAt)}`,
  ];
  if (job.failureClass) lines.push(`Failure class: ${job.failureClass}`);
  if (job.willRetry != null) lines.push(`Restart:   ${job.willRetry ? "the server will start it again by itself" : "the server does not promise to start it again by itself"}`);
  if (job.startedAt != null) lines.push(`Started:   ${formatTimestamp(job.startedAt)}`);
  if (job.completedAt != null) lines.push(`Completed: ${formatTimestamp(job.completedAt)}`);
  if (job.totalFiles) {
    const pct = job.fileCount ? Math.round((job.fileCount / job.totalFiles) * 100) : 0;
    lines.push(`Progress:  ${job.fileCount ?? 0}/${job.totalFiles} files (${pct}%)`);
  } else if (job.fileCount) {
    lines.push(`Files:     ${job.fileCount}`);
  }
  if (job.extractedSize) lines.push(`Extracted: ${formatBytes(job.extractedSize)}`);
  if (job.error) lines.push(`Error:     ${job.error}`);
  return lines.join("\n");
}

export function formatStorageUsage(usage: StorageUsage | null): string {
  if (!usage) return "nothing counted yet";
  return `${formatBytes(usage.totalSize)} in ${usage.assetCount} ${usage.assetCount === 1 ? "asset" : "assets"}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** `on` / `off`, the spelling every boolean switch in this CLI takes. */
export function parseOnOff(value: string, flag: string): boolean {
  if (value === "on") return true;
  if (value === "off") return false;
  throw new Error(`${flag} takes on or off`);
}

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

/** `90`, `90s`, `30m`, `24h` or `7d`, in seconds. */
export function parseDuration(value: string, flag: string): number {
  const match = /^(\d+)([smhd]?)$/.exec(value.trim());
  if (!match) throw new Error(`${flag} takes a duration such as 3600, 30m, 24h or 7d`);
  return Number(match[1]) * DURATION_UNITS[match[2] || "s"];
}

export class CliError extends Error {
  constructor(message: string, readonly fields: Record<string, unknown>) {
    super(message);
  }
}

export function errorText(e: unknown): string {
  const parts = e instanceof Error ? [e.message, e.cause instanceof Error ? e.cause.message : ""] : [String(e)];
  return parts.filter(Boolean).join(": ").replace(/[\s\p{Cc}]+/gu, " ").trim();
}

export async function printError(e: unknown, json: boolean): Promise<void> {
  const error = errorText(e);
  const fields = e instanceof CliError ? e.fields : {};
  const line = json ? JSON.stringify({ ok: false, error, ...fields }) : `Error: ${error}`;
  const stream = json ? process.stdout : process.stderr;
  await new Promise<void>(done => stream.write(line + "\n", () => done()));
}

// --- HTTP helpers ---

const fieldError = z.object({ field: z.string(), code: z.string().optional(), detail: z.string() });
type Refusal = { detail: string; code?: string; errors?: z.infer<typeof fieldError>[] };
const refusal: z.ZodType<Refusal> = z.union([
  z.object({ detail: z.string(), code: z.string(), errors: z.array(fieldError).optional().catch(undefined) }),
  z.object({ error: z.string(), code: z.string().optional().catch(undefined) }).transform(({ error, code }) => ({ detail: error, code })),
  z.object({ error: z.array(z.object({
    path: z.array(z.union([z.string(), z.number()])).default([]), code: z.string().optional(), message: z.string(),
  })) }).transform(({ error }) => ({
    detail: "", errors: error.map(({ path, code, message }) => ({ field: path.join("."), code, detail: message })),
  })),
  z.object({ success: z.literal(false), error: z.array(z.unknown()) }).transform(() => ({ detail: "Invalid request" })),
]);

export class ApiError extends CliError {
  constructor(readonly status: number, readonly refusal: Refusal | undefined, text: string, what?: string) {
    const errors = refusal?.errors;
    const messages = errors?.map(({ field, detail }) => field ? `${field}: ${detail}` : detail).join("; ");
    const repeated = errors?.length === 1 && errors[0].detail === refusal?.detail;
    let reason = refusal ? [repeated ? "" : refusal.detail, messages].filter(Boolean).join(": ") : text;
    if (errors?.some(({ code }) => code === "unrecognized_keys")) reason += " The server may be older than this client.";
    super(what ? `${what} failed (${status}): ${reason}` : `${status}: ${reason}`, {
      status, code: refusal?.code, errors: errors?.length ? errors : undefined,
    });
  }

  get code() {
    return this.refusal?.code;
  }
}

export async function apiError(res: Response, what?: string): Promise<ApiError> {
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // A proxy may send an error page.
  }
  return new ApiError(res.status, refusal.safeParse(body).data, text, what);
}

const TOKEN_REFRESH_BUFFER_MS = 60 * 1000; // refresh 60s before expiry

let warnedExpired = false;
// One command makes many requests, and each would wait for a provider that does not answer.
let failedRefreshToken: string | undefined;

/** The stored login, refreshed first when it is expired or about to be. */
export async function freshCredentials(): Promise<ReturnType<typeof loadCredentials>> {
  const creds = loadStoredCredentials();
  const due = creds?.expiresAt && creds.expiresAt - Date.now() < TOKEN_REFRESH_BUFFER_MS;
  if (due && creds.refreshToken !== failedRefreshToken) {
    if (!(await refreshAccessToken())) failedRefreshToken = creds.refreshToken;
  }
  const usable = loadCredentials();
  if (creds && !usable && !warnedExpired) {
    warnedExpired = true;
    console.error("Your login has expired and could not be renewed, so this command runs without it. Run: reearth-serve login");
  }
  return usable;
}

export async function commonHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  const creds = await freshCredentials();

  if (creds) {
    headers["Authorization"] = `Bearer ${creds.accessToken}`;
    // Authenticated calls bind to the configured default project so upload
    // endpoints can enforce project scope. GET endpoints ignore this header.
    const defaultProject = loadConfig().defaultProject;
    if (defaultProject) headers["X-Project-Id"] = defaultProject;
  }
  if (!creds) {
    // Demo mode: always send session ID
    headers["X-Session-Id"] = loadOrCreateSessionId();
  }
  return headers;
}

/**
 * Adopt a server-issued session ID from a response.
 *
 * The server only trusts session IDs it issued itself: an upload that
 * carries an unknown or expired X-Session-Id starts a new session, returned in
 * the response's X-Session-Id header. Persist it so the next request (e.g.
 * completing the upload session this request created) belongs to the same
 * session. Otherwise it fails its ownership check. `sent` decides,
 * not the login saved now, which another command may have changed since. A
 * server without sign-in starts a session for a request with a login too, and
 * that one must not replace the session that owns earlier uploads.
 */
export function adoptSessionId(res: Response, sent: Record<string, string>): void {
  if (sent.Authorization) return;
  const issued = res.headers.get("X-Session-Id");
  if (issued && issued !== loadSessionId()) {
    saveSessionId(issued);
  }
}

export async function apiGet<T>(endpoint: string, path: string): Promise<T> {
  const headers = await commonHeaders();
  const res = await fetch(`${endpoint}${path}`, { headers });
  adoptSessionId(res, headers);

  if (!res.ok) {
    throw await apiError(res);
  }
  return res.json() as Promise<T>;
}

export async function apiList<T, K extends "project" | "member">(
  endpoint: string, path: string, kind: K, idOf: (item: T) => string,
): Promise<T[]> {
  const key = `${kind}s` as const;
  const items: T[] = [];
  const seenIds = new Set<string>();
  let next = path;
  for (;;) {
    const page = await apiGet<Record<typeof key, T[]> & { cursor?: string }>(endpoint, next);
    for (const item of page[key]) {
      const id = idOf(item);
      if (seenIds.has(id)) throw new Error(`The server listed a ${kind} twice. Try again.`);
      seenIds.add(id);
      items.push(item);
    }
    if (page.cursor === undefined) return items;
    if (page[key].length === 0) throw new Error("The server returned an empty page with a cursor. Try again.");
    next = path + "?" + new URLSearchParams({ cursor: page.cursor });
  }
}

export async function apiPost<T>(endpoint: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...(await commonHeaders()) };
  if (body) headers["Content-Type"] = "application/json";

  const res = await fetch(`${endpoint}${path}`, {
    method: "POST",
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  adoptSessionId(res, headers);

  if (!res.ok) {
    throw await apiError(res);
  }
  return res.json() as Promise<T>;
}

export async function apiPatch<T>(endpoint: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...(await commonHeaders()) };
  if (body) headers["Content-Type"] = "application/json";

  const res = await fetch(`${endpoint}${path}`, {
    method: "PATCH",
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  adoptSessionId(res, headers);

  if (!res.ok) {
    throw await apiError(res);
  }
  return res.json() as Promise<T>;
}

export async function apiPut<T>(endpoint: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...(await commonHeaders()) };
  if (body) headers["Content-Type"] = "application/json";

  const res = await fetch(`${endpoint}${path}`, {
    method: "PUT",
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  adoptSessionId(res, headers);

  if (!res.ok) {
    throw await apiError(res);
  }
  return res.json() as Promise<T>;
}

export async function apiDelete(endpoint: string, path: string): Promise<void> {
  const headers = await commonHeaders();
  const res = await fetch(`${endpoint}${path}`, { method: "DELETE", headers });
  adoptSessionId(res, headers);

  if (!res.ok) throw await apiError(res);
  if (res.status !== 204) {
    throw new CliError(`Deletion is not confirmed: expected HTTP 204, received ${res.status}`, { status: res.status });
  }
}

// --- File helpers ---

export function parseSrc(src: string): { assetId: string; filePath: string | null } {
  const colonIdx = src.indexOf(":");
  if (colonIdx === -1) {
    return { assetId: src, filePath: null };
  }
  return { assetId: src.slice(0, colonIdx), filePath: src.slice(colonIdx + 1) };
}

export class DownloadFailed extends CliError {
  constructor(readonly status: number, url: string) {
    super(`Download failed (${status}): ${url}`, { status });
  }
}

export type Unservable = "unavailable" | "undecodable";

export function unservable(err: unknown): Unservable | null {
  if (!(err instanceof DownloadFailed)) return null;
  if (err.status === 404) return "unavailable";
  if (err.status === 501) return "undecodable";
  return null;
}

export function unservableSummary(counts: Record<Unservable, number>): string[] {
  const parts: string[] = [];
  if (counts.unavailable > 0) parts.push(`${counts.unavailable} file(s) not yet available (extraction may be in progress)`);
  if (counts.undecodable > 0) parts.push(`${counts.undecodable} file(s) Serve cannot decode`);
  return parts;
}

const openDownloads = new Set<string>();

process.once("exit", () => {
  for (const path of openDownloads) {
    try {
      unlinkSync(path);
    } catch {
      // Keep the original failure and try the remaining files.
    }
  }
});

export async function downloadFile(
  url: string,
  dest: string,
  force = false,
  headers: Record<string, string> = {},
): Promise<boolean> {
  if (!force && existsSync(dest)) {
    return false; // skipped
  }
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new DownloadFailed(res.status, url);
  }
  if (!res.body) {
    throw new Error("Empty response body");
  }

  mkdirSync(dirname(dest), { recursive: true });
  const current = lstatSync(dest, { throwIfNoEntry: false });
  let path = dest;
  let fd: number | undefined;
  if (current?.isFile()) {
    accessSync(dest, constants.W_OK);
    path = join(dirname(dest), `.serve-${randomUUID()}`);
    fd = openSync(path, "wx", 0o600);
    openDownloads.add(path);
    fchmodSync(fd, current.mode & 0o777);
  }
  const ws = createWriteStream(path, { fd });
  await res.body.pipeTo(Writable.toWeb(ws) as WritableStream<Uint8Array>);
  if (fd !== undefined) {
    renameSync(path, dest);
    openDownloads.delete(path);
  }
  return true;
}

const fileId = ({ dev, ino }: BigIntStats) => `${dev}:${ino}`;

export function targetId(path: string): string | undefined {
  try {
    return fileId(statSync(path, { bigint: true }));
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP" || error.code === "ENAMETOOLONG") return undefined;
    }
    throw error;
  }
}

export function extraLocalFiles(dir: string, listed: ReadonlySet<string>): string[] {
  if (!targetId(dir)) return [];
  const needed = new Set<string>();
  for (const name of listed) {
    const id = targetId(join(dir, name));
    if (id) needed.add(id);
  }

  const results: string[] = [];
  const walk = (d: string, prefix: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      const name = prefix + entry.name;
      if (entry.isDirectory()) walk(full, name + "/");
      else if (!entry.isSymbolicLink() && !listed.has(name)) {
        const id = fileId(lstatSync(full, { bigint: true }));
        if (!needed.has(id)) results.push(full);
      }
    }
  };
  walk(dir, "");
  return results;
}

export async function* streamNdjson(
  endpoint: string,
  path: string,
  extraHeaders: Record<string, string> = {},
): AsyncGenerator<FileEntry> {
  const res = await fetch(`${endpoint}${path}`, {
    headers: { ...extraHeaders, ...(await commonHeaders()) },
  });
  if (!res.ok) {
    throw await apiError(res);
  }
  if (!res.body) return;

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read().catch((cause: unknown) => {
      throw new Error("File list interrupted", { cause });
    });
    if (done) break;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line) continue;
      yield JSON.parse(line) as FileEntry;
    }
  }
  if (buffer) {
    yield JSON.parse(buffer) as FileEntry;
  }
}

export async function collectFiles(
  endpoint: string,
  path: string,
  extraHeaders: Record<string, string> = {},
): Promise<FileEntry[]> {
  const files: FileEntry[] = [];
  for await (const entry of streamNdjson(endpoint, path, extraHeaders)) {
    files.push(entry);
  }
  return files;
}

// --- Site passwords (ADR-013 B7) ---

/**
 * Where a site password may come from, in order: the environment (so a script
 * or a CI job can set it once) and `--password`, which prompts.
 *
 * Never a command-line *value*: an argument is visible in `ps`, in shell
 * history and in CI logs, which is exactly what a shared password must not be.
 */
export const SITE_PASSWORD_ENV = "REEARTH_SERVE_SITE_PASSWORD";

/**
 * Read a password without echoing it.
 *
 * `readline` is put in raw mode and the terminal is written to directly, so
 * nothing lands in the scrollback. With no TTY (a pipe, a CI runner) the
 * environment variable is the supported route and this refuses rather than
 * silently reading a line from stdin.
 */
export async function promptPassword(label: string): Promise<string> {
  const { createInterface } = await import("node:readline");
  if (!process.stdin.isTTY) {
    throw new Error(`${label} requires a terminal; set ${SITE_PASSWORD_ENV} instead`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    return await new Promise<string>((resolve) => {
      const onKeypress = (chunk: Buffer | string) => {
        // Re-print the prompt without the characters readline just echoed.
        const text = String(chunk);
        if (text !== "\r" && text !== "\n") {
          process.stderr.write(`\r[2K${label}: `);
        }
      };
      process.stdin.on("data", onKeypress);
      rl.question(`${label}: `, (answer) => {
        process.stdin.off("data", onKeypress);
        process.stderr.write("\n");
        resolve(answer);
      });
    });
  } finally {
    rl.close();
  }
}

/** Ask twice and refuse a mismatch — a typo here locks a site out of itself. */
export async function promptPasswordTwice(): Promise<string> {
  const first = await promptPassword("Password");
  const second = await promptPassword("Confirm password");
  if (first !== second) throw new Error("Passwords do not match");
  return first;
}

/**
 * The `Authorization: Basic` header a protected site's files are fetched with,
 * or `{}` when no password is configured.
 *
 * The user half is ignored by the server, so it is a fixed label rather than
 * anything about the caller.
 */
export function basicAuthHeader(password: string | undefined): Record<string, string> {
  if (!password) return {};
  return { Authorization: `Basic ${Buffer.from(`viewer:${password}`).toString("base64")}` };
}

/**
 * The `Authorization` a file download sends: Basic when a site password is
 * configured, else the login token, so a project member reads a restricted
 * asset with the same commands (ADR-014 §6). Public files ignore either.
 *
 * Returns a resolver to call per request, because a long `cp -r` or `sync`
 * can outlive the login token. Concurrent callers share one in-flight
 * resolution, so parallel workers trigger at most one refresh.
 */
export function downloadAuth(password: string | undefined): () => Promise<Record<string, string>> {
  if (password) {
    const header = basicAuthHeader(password);
    return async () => header;
  }
  let pending: Promise<Record<string, string>> | null = null;
  return () => {
    pending ??= freshCredentials()
      .then((creds): Record<string, string> => (creds ? { Authorization: `Bearer ${creds.accessToken}` } : {}))
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

/**
 * Resolve a site password for a download command: the environment first, then
 * `--password`, which prompts.
 */
export async function resolveSitePassword(flag: boolean | undefined): Promise<string | undefined> {
  const fromEnv = process.env[SITE_PASSWORD_ENV];
  if (fromEnv) return fromEnv;
  if (!flag) return undefined;
  return promptPassword("Site password");
}
