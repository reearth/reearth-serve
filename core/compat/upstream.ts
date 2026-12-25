import type { ExactHashes } from "./model";

/**
 * The operator's upstream profiles (ADR-019 section 7), set as
 * `COMPAT_UPSTREAMS`: `{"<name>": {"endpoint", "region", "bucket",
 * "accessKeyId", "secretAccessKey", "projectId"}}`. A profile is a secret of
 * the operator: a project names one and never sees what is in it.
 */
export type UpstreamProfile = {
  name: string;
  /** Scheme and authority of a store that answers path-style requests. */
  origin: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The one project whose buckets may name this profile. */
  projectId: string;
};

export type UpstreamObject = {
  size: number;
  contentType: string;
  contentEncoding: string | null;
  /** As the upstream sent it, quotes included. It names these bytes in a later conditional read. */
  etag: string;
  modified: Date;
  md5: Uint8Array | null;
  crc32c: number | null;
  userMeta: Record<string, string>;
};

/** Why an upstream gave no answer. Never its own text, which could say anything. */
export type UpstreamFailure = "refused" | "redirected" | "status" | "timeout" | "network" | "malformed" | "changed";

export type UpstreamResult<T> = { ok: true; value: T } | { ok: false; reason: UpstreamFailure; status?: number };

export type ByteSpan = { offset: number; length: number };

export interface Upstream {
  readonly name: string;
  /** Null when the upstream has no such object, or could not have one under this key. */
  head(key: string): Promise<UpstreamResult<UpstreamObject | null>>;
  /** The stored bytes of `object`, or a span of them. The stream fails unless exactly that many arrive. */
  read(key: string, object: UpstreamObject, span: ByteSpan | null): Promise<UpstreamResult<ReadableStream<Uint8Array>>>;
}

export interface Upstreams {
  /** The profile `name` when `projectId` may use it. Another project's reads the same as none. */
  find(name: string, projectId: string): Upstream | null;
  /** The largest object this runtime copies in one step. */
  readonly maxImportBytes: number;
}

export function exactHashesOf({ md5, crc32c }: UpstreamObject): ExactHashes | null {
  return md5 && crc32c !== null ? { md5, crc32c } : null;
}

const SETTING = "COMPAT_UPSTREAMS";
const FIELDS = ["endpoint", "region", "bucket", "accessKeyId", "secretAccessKey", "projectId"] as const;
export const UPSTREAM_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

export function isLoopback(url: URL): boolean {
  return LOOPBACK.test(url.hostname);
}

/** An https URL, or http on this machine, for a request that carries a credential. Null for anything else. */
export function parseSecureUrl(raw: string): URL | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  const secure = url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url));
  return secure && url.username === "" && url.password === "" && url.hash === "" ? url : null;
}

/** Null when unset. Anything malformed or partial is an error that shows no value, so the runtime refuses to start. */
export function parseUpstreams(raw: string | undefined): ReadonlyMap<string, UpstreamProfile> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${SETTING}: not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${SETTING}: expected an object of named profiles`);
  return new Map(Object.entries(parsed).map(([name, value]) => [name, parseProfile(name, value)]));
}

function parseProfile(name: string, value: unknown): UpstreamProfile {
  if (!UPSTREAM_NAME.test(name)) throw new Error(`${SETTING}: a profile name is up to 63 lowercase letters, digits and '-'`);
  const refuse = (detail: string) => new Error(`${SETTING}: profile ${name}: ${detail}`);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw refuse(`expected an object with ${FIELDS.join(", ")}`);
  const given = value as Record<string, unknown>;
  if (Object.keys(given).some((field) => !(FIELDS as readonly string[]).includes(field))) throw refuse(`has a field other than ${FIELDS.join(", ")}`);
  const [endpoint, region, bucket, accessKeyId, secretAccessKey, projectId] = FIELDS.map((field) => {
    const text = given[field];
    if (typeof text !== "string" || text === "" || /[\s\p{Cc}]/u.test(text)) throw refuse(`${field} is missing or not a plain string`);
    return text;
  });
  const url = parseSecureUrl(endpoint);
  if (!url || url.pathname !== "/" || url.search !== "") throw refuse("endpoint must be an https origin, or http on localhost, with no path");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,254}$/.test(bucket) || bucket.includes("..")) throw refuse("bucket is not a bucket name");
  return { name, origin: url.origin, region, bucket, accessKeyId, secretAccessKey, projectId };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const profile = {
    endpoint: "https://storage.example.test", region: "auto", bucket: "media", accessKeyId: "AK", secretAccessKey: "s3cr3t", projectId: "p1",
  };
  const parse = (value: unknown) => parseUpstreams(JSON.stringify(value));

  test("profiles are read by name, and unset is off", () => {
    expect(parseUpstreams(undefined)).toBeNull();
    expect(parseUpstreams("")).toBeNull();
    const { endpoint, ...rest } = profile;
    expect(parse({ old: profile })!.get("old")).toEqual({ name: "old", origin: endpoint, ...rest });
    expect(parse({ old: { ...profile, endpoint: "http://127.0.0.1:9000" } })!.get("old")!.origin).toBe("http://127.0.0.1:9000");
  });

  test.each([
    ["not JSON", "{s3cr3t"],
    ["a list", JSON.stringify([profile])],
    ["a bad name", JSON.stringify({ "Old One": profile })],
    ["no secret", JSON.stringify({ old: { ...profile, secretAccessKey: undefined } })],
    ["an empty project", JSON.stringify({ old: { ...profile, projectId: "" } })],
    ["an unknown field", JSON.stringify({ old: { ...profile, prefix: "x" } })],
    ["plain http", JSON.stringify({ old: { ...profile, endpoint: "http://storage.example.test" } })],
    ["a loopback look-alike", JSON.stringify({ old: { ...profile, endpoint: "http://localhost.example.test" } })],
    ["credentials in the endpoint", JSON.stringify({ old: { ...profile, endpoint: "https://u:s3cr3t@storage.example.test" } })],
    ["a path in the endpoint", JSON.stringify({ old: { ...profile, endpoint: "https://storage.example.test/other" } })],
    ["a bucket with a slash", JSON.stringify({ old: { ...profile, bucket: "a/b" } })],
    ["a line break in a value", JSON.stringify({ old: { ...profile, region: "auto\nx" } })],
  ])("%s is refused without showing a value", (_, raw) => {
    expect(() => parseUpstreams(raw)).toThrow(/^COMPAT_UPSTREAMS: (?!.*s3cr3t)/);
  });
}
