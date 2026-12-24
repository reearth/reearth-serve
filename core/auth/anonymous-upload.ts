/**
 * The startup check that anonymous (demo-mode) upload on a public deployment
 * is a deliberate choice.
 *
 * `ANONYMOUS_UPLOAD_ENABLED=true` alone turns it on only when `BASE_URL` is a
 * loopback host. Anywhere else it also needs
 * `ANONYMOUS_UPLOAD_IN_PRODUCTION=true`, and Serve refuses to start without
 * it rather than open uploads to the internet on one flag.
 *
 * `BASE_URL` is what the operator says, not where the server is reachable, so
 * the check relies on it being right on Workers. On Node, where it defaults to
 * localhost, the server also listens on loopback only without the second
 * setting (`NodeConfig.loopbackOnly`). A proxy on the same host still reaches
 * it there, so behind one the check relies on `BASE_URL` too.
 */

export type AnonymousUploadEnv = Partial<Record<
  "ANONYMOUS_UPLOAD_ENABLED" | "ANONYMOUS_UPLOAD_IN_PRODUCTION" | "BASE_URL",
  string | undefined
>>;

/** `localhost`, `*.localhost`, 127.0.0.0/8 or `[::1]`; an unparsable URL is not. */
function loopbackHost(baseUrl: string | undefined): { host: string; loopback: boolean } {
  let host: string;
  try {
    host = new URL(baseUrl ?? "").hostname.replace(/\.$/, "");
  } catch {
    return { host: baseUrl ?? "(unset)", loopback: false };
  }
  const loopback = host === "localhost" || host.endsWith(".localhost") ||
    /^127\.\d+\.\d+\.\d+$/.test(host) || host === "[::1]";
  return { host, loopback };
}

/**
 * Whether anonymous upload is on. Only the exact string "true" counts for
 * either variable. Throws when it is asked for on a non-loopback base URL
 * without `ANONYMOUS_UPLOAD_IN_PRODUCTION=true`.
 */
export function anonymousUploadEnabled(env: AnonymousUploadEnv, baseUrl = env.BASE_URL): boolean {
  if (env.ANONYMOUS_UPLOAD_ENABLED !== "true") return false;
  const { host, loopback } = loopbackHost(baseUrl);
  if (loopback || env.ANONYMOUS_UPLOAD_IN_PRODUCTION === "true") return true;
  throw new Error(
    `ANONYMOUS_UPLOAD_ENABLED is "true" but BASE_URL host "${host}" is not loopback, so anyone on the internet could upload; ` +
    'set ANONYMOUS_UPLOAD_IN_PRODUCTION="true" to keep anonymous upload on, or unset ANONYMOUS_UPLOAD_ENABLED to turn it off',
  );
}
