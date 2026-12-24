import { credential, flag, isLoopback, SecretKey } from "../s3/config";

export type LibsqlConfig = {
  /** Origin of the Hrana server. */
  origin: string;
  /** Null only for a server on a loopback address. */
  authToken: SecretKey | null;
};

type Env = Record<string, string | undefined>;

/**
 * Read `DATABASE_*`. Null when `DATABASE_URL` is not set; an empty value counts
 * as unset. Other `DATABASE_*` names are left alone, because hosting platforms
 * set some of their own.
 *
 * Errors name the variable and the rule but never the value, because a pasted
 * URL may contain a password.
 */
export function parseLibsqlConfig(env: Env): LibsqlConfig | null {
  if (!env.DATABASE_URL) {
    const stray = ["DATABASE_AUTH_TOKEN", "DATABASE_ALLOW_HTTP"].filter((name) => env[name]);
    if (stray.length > 0) throw new Error(`${stray.join(" and ")} needs DATABASE_URL`);
    return null;
  }
  if (env.SQLITE_PATH) throw new Error("set only one of DATABASE_URL and SQLITE_PATH");

  const allowHttp = flag(env, "DATABASE_ALLOW_HTTP", false);
  if (!URL.canParse(env.DATABASE_URL)) throw new Error("DATABASE_URL must be an absolute URL");
  const url = new URL(env.DATABASE_URL);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("DATABASE_URL must start with https:// or http://");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error(
      "DATABASE_URL must contain only a scheme, a host and an optional port; put the token in DATABASE_AUTH_TOKEN",
    );
  }
  const loopback = isLoopback(url.hostname.replace(/^\[|\]$/g, ""));
  if (url.protocol === "http:" && !loopback && !allowHttp) {
    throw new Error("DATABASE_URL must use https://; set DATABASE_ALLOW_HTTP=true to send queries and the token unencrypted");
  }
  if (!env.DATABASE_AUTH_TOKEN) {
    if (!loopback) throw new Error("DATABASE_URL needs DATABASE_AUTH_TOKEN unless the server is on a loopback address");
    return { origin: url.origin, authToken: null };
  }
  return { origin: url.origin, authToken: new SecretKey(credential(env, "DATABASE_AUTH_TOKEN")) };
}
