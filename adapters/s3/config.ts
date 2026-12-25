import { isIP } from "node:net";

/** Keeps the secret key out of `console.log` and `JSON.stringify`. */
export class SecretKey {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }
}

export type S3Config = {
  /** Origin the server sends requests to. */
  endpoint: string;
  /** Origin put in presigned URLs. */
  publicEndpoint: string;
  accessKeyId: string;
  secretAccessKey: SecretKey;
  bucket: string;
  region: string;
  pathStyle: boolean;
};

type Env = Record<string, string | undefined>;

const PREFIX = "OBJECT_STORE_";
const REQUIRED = [
  "OBJECT_STORE_ENDPOINT",
  "OBJECT_STORE_ACCESS_KEY_ID",
  "OBJECT_STORE_SECRET_ACCESS_KEY",
  "OBJECT_STORE_BUCKET",
] as const;
const KNOWN: readonly string[] = [
  ...REQUIRED,
  "OBJECT_STORE_REGION",
  "OBJECT_STORE_PATH_STYLE",
  "OBJECT_STORE_PUBLIC_ENDPOINT",
  "OBJECT_STORE_ALLOW_HTTP",
];

/**
 * Read `OBJECT_STORE_*`. Null when none is set; an empty value counts as unset.
 *
 * Errors name the variable and the rule but never the value, because a pasted
 * endpoint may contain a password.
 */
export function parseS3Config(env: Env): S3Config | null {
  const present = Object.keys(env).filter((name) => name.startsWith(PREFIX) && env[name]);
  if (present.length === 0) return null;

  const unknown = present.filter((name) => !KNOWN.includes(name));
  if (unknown.length > 0) throw new Error(`unknown object storage setting: ${unknown.join(", ")}`);

  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`object storage is only partly configured; also set ${missing.join(", ")}`);
  }

  const allowHttp = flag(env, "OBJECT_STORE_ALLOW_HTTP", false);
  const pathStyle = flag(env, "OBJECT_STORE_PATH_STYLE", true);
  const endpoint = origin(env, "OBJECT_STORE_ENDPOINT", { allowHttp, pathStyle });
  return {
    endpoint,
    publicEndpoint: env.OBJECT_STORE_PUBLIC_ENDPOINT
      ? origin(env, "OBJECT_STORE_PUBLIC_ENDPOINT", { allowHttp, pathStyle })
      : endpoint,
    accessKeyId: credential(env, "OBJECT_STORE_ACCESS_KEY_ID"),
    secretAccessKey: new SecretKey(credential(env, "OBJECT_STORE_SECRET_ACCESS_KEY")),
    bucket: bucketName(env.OBJECT_STORE_BUCKET ?? "", pathStyle),
    region: regionName(env.OBJECT_STORE_REGION || "auto"),
    pathStyle,
  };
}

export function flag(env: Env, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (!value) return fallback;
  if (value !== "true" && value !== "false") throw new Error(`${name} must be "true" or "false"`);
  return value === "true";
}

function origin(env: Env, name: string, rules: { allowHttp: boolean; pathStyle: boolean }): string {
  const value = env[name] ?? "";
  if (!URL.canParse(value)) throw new Error(`${name} must be an absolute URL`);
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${name} must start with https:// or http://`);
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error(`${name} must contain only a scheme, a host and an optional port`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol === "http:" && !isLoopback(host) && !rules.allowHttp) {
    throw new Error(`${name} must use https://; set OBJECT_STORE_ALLOW_HTTP=true to send files unencrypted`);
  }
  if (!rules.pathStyle && (host === "localhost" || isIP(host) !== 0)) {
    throw new Error(`${name} must be a domain name when OBJECT_STORE_PATH_STYLE is false`);
  }
  return url.origin;
}

export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

/** Rejected here because the HTTP layer quotes a header it refuses, key ID included. */
export function credential(env: Env, name: string): string {
  const value = env[name] ?? "";
  if (!/^[\x21-\x7e]+$/.test(value)) throw new Error(`${name} must be printable ASCII without spaces`);
  return value;
}

function bucketName(value: string, pathStyle: boolean): string {
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value)) {
    throw new Error(
      "OBJECT_STORE_BUCKET must be 3 to 63 lowercase letters, digits, dots or hyphens, with a letter or digit at each end",
    );
  }
  if (!pathStyle && value.includes(".")) {
    throw new Error("OBJECT_STORE_BUCKET must not contain a dot when OBJECT_STORE_PATH_STYLE is false");
  }
  return value;
}

function regionName(value: string): string {
  if (!/^[a-z0-9-]+$/.test(value)) {
    throw new Error("OBJECT_STORE_REGION must be lowercase letters, digits or hyphens");
  }
  return value;
}
