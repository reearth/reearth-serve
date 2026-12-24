import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { decodeJwt } from "jose";
import open from "open";
import { loadConfig, saveConfig, loadStoredCredentials, saveCredentials, clearCredentials, type Credentials } from "./config";

const CALLBACK_PORT = 18920;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const PROVIDER_TIMEOUT_MS = 30 * 1000;

export interface LoginFlags {
  issuer?: string;
  clientId?: string;
  audience?: string;
}

/**
 * Resolve OIDC issuer, client ID and API audience from flags, env vars, or config file.
 */
function resolveOidc(flags: LoginFlags): { issuer: string; clientId: string; audience?: string } {
  const config = loadConfig();
  const issuer = flags.issuer || process.env.REEARTH_SERVE_OIDC_ISSUER || config.oidcIssuer;
  const clientId = flags.clientId || process.env.REEARTH_SERVE_CLIENT_ID || config.clientId;
  const audience = flags.audience || process.env.REEARTH_SERVE_OIDC_AUDIENCE || config.oidcAudience;

  if (!issuer) {
    throw new Error("OIDC issuer not configured. Use --issuer, REEARTH_SERVE_OIDC_ISSUER env var, or run: reearth-serve config set oidcIssuer <url>");
  }
  if (!clientId) {
    throw new Error("Client ID not configured. Use --client-id, REEARTH_SERVE_CLIENT_ID env var, or run: reearth-serve config set clientId <id>");
  }

  return { issuer, clientId, audience };
}

/**
 * Generate PKCE code verifier and challenge.
 */
function generatePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

/** Call the identity provider, and give up when it does not answer. */
async function providerFetch(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`No answer from the identity provider at ${new URL(url).origin}`, { cause: e });
  }
}

/**
 * Discover OIDC endpoints from the issuer's well-known configuration.
 */
export async function discoverOidc(issuer: string): Promise<{
  authorizationEndpoint: string;
  tokenEndpoint: string;
  scopesSupported: string[];
}> {
  const url = new URL(".well-known/openid-configuration", issuer.endsWith("/") ? issuer : `${issuer}/`);
  const res = await providerFetch(url.toString());
  if (!res.ok) {
    throw new Error(`Failed to fetch OIDC configuration from ${url}: ${res.status}`);
  }
  const config = await res.json() as {
    authorization_endpoint: string;
    token_endpoint: string;
    scopes_supported?: string[];
  };
  // The system launcher opens this address, and it would open a file or an application too.
  if (!/^https?:\/\//i.test(config.authorization_endpoint)) {
    throw new Error("The identity provider's authorization endpoint is not a web address");
  }
  return {
    authorizationEndpoint: config.authorization_endpoint,
    tokenEndpoint: config.token_endpoint,
    scopesSupported: config.scopes_supported ?? [],
  };
}

/**
 * Listen on the loopback address for the OAuth callback.
 *
 * Only a request that carries this login's `state` settles `code`. Any other
 * request is refused and the wait goes on, so another page in the browser can
 * neither supply a code nor end the login.
 */
async function startCallbackServer(
  port: number,
  state: string,
  timeoutMs: number,
): Promise<{ redirectUri: string; code: Promise<string>; close: () => void }> {
  let resolve!: (code: string) => void;
  let reject!: (reason: Error) => void;
  const code = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const server = createServer((req, res) => {
    const reply = (status: number, message: string, settle?: () => void) => {
      if (settle) res.once("close", settle);
      res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        Connection: "close",
      });
      res.end(message);
    };

    const target = req.url ?? "/";
    const url = URL.canParse(target, "http://localhost") ? new URL(target, "http://localhost") : null;
    if (url?.pathname !== "/callback") return reply(404, "Not found");
    if (url.searchParams.get("state") !== state) {
      return reply(400, "This response does not belong to the login in progress. Run login again.");
    }

    const error = url.searchParams.get("error");
    if (error) {
      const description = url.searchParams.get("error_description");
      const detail = (description ? `${error}: ${description}` : error).replace(/\p{Cc}/gu, " ");
      return reply(400, "Login failed. The terminal shows the reason. You can close this tab.", () =>
        reject(new Error(`The identity provider refused the login: ${detail}`)));
    }

    const value = url.searchParams.get("code");
    if (!value) return reply(400, "The response has no authorization code.");
    reply(200, "Login received. Return to the terminal. You can close this tab.", () => resolve(value));
  });

  await new Promise<void>((listening, failed) => {
    server.once("error", (e: NodeJS.ErrnoException) =>
      failed(e.code === "EADDRINUSE"
        ? new Error(`Port ${port} is in use, and login needs it for the callback. Is another login running?`)
        : e));
    server.listen(port, "127.0.0.1", listening);
  });

  const timer = setTimeout(
    () => reject(new Error(`Login timed out after ${timeoutMs / 1000} seconds without a response from the browser. Run login again.`)),
    timeoutMs,
  );

  return {
    redirectUri: `http://localhost:${(server.address() as AddressInfo).port}/callback`,
    code,
    close: () => {
      clearTimeout(timer);
      server.close();
      // A browser may hold a spare connection open, which would keep the process alive.
      server.closeAllConnections();
    },
  };
}

/** The server verifies access tokens as JWTs, so an opaque one would fail on every request. */
function assertJwt(accessToken: string, audience: string | undefined): void {
  try {
    decodeJwt(accessToken);
  } catch {
    throw new Error(
      "Login failed: the identity provider returned an access token that is not a JWT, so the server cannot verify it. " +
      (audience
        ? `Check that --audience names an API registered with the provider (sent: ${audience}).`
        : "Pass --audience <value> with the API audience the server expects (its OIDC_AUDIENCE)."),
    );
  }
}

/**
 * Exchange authorization code for tokens.
 */
async function exchangeCode(
  tokenEndpoint: string,
  code: string,
  clientId: string,
  codeVerifier: string,
  redirectUri: string,
): Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }> {
  const res = await providerFetch(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token exchange failed: ${res.status} ${text}`);
  }

  const data = await res.json() as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
  };
}

/**
 * Refresh the access token using the stored refresh token.
 * Returns the new access token, or null if refresh is not possible.
 */
export async function refreshAccessToken(): Promise<string | null> {
  const creds = loadStoredCredentials();
  if (!creds?.refreshToken || !creds.issuer || !creds.clientId) return null;

  try {
    const endpoints = await discoverOidc(creds.issuer);
    const res = await providerFetch(endpoints.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: creds.refreshToken,
        client_id: creds.clientId,
      }),
    });

    if (!res.ok) return null;

    const data = await res.json() as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
    };

    // A bad reply must not replace a login that a later refresh can still renew.
    decodeJwt(data.access_token);
    saveCredentials({
      ...creds,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? creds.refreshToken,
      expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    });

    return data.access_token;
  } catch {
    return null;
  }
}

/**
 * Login via OAuth2 Authorization Code Flow with PKCE.
 */
export async function login(
  flags: LoginFlags,
  {
    openBrowser = open as (url: string) => Promise<unknown>,
    port = CALLBACK_PORT,
    timeoutMs = LOGIN_TIMEOUT_MS,
  } = {},
): Promise<void> {
  const { issuer, clientId, audience } = resolveOidc(flags);
  const { codeVerifier, codeChallenge } = generatePkce();
  const state = randomBytes(32).toString("base64url");
  const endpoints = await discoverOidc(issuer);

  const scopes = ["openid", "email", "profile"];
  if (endpoints.scopesSupported.includes("offline_access")) scopes.push("offline_access");

  const callback = await startCallbackServer(port, state, timeoutMs);
  try {
    const authUrl = new URL(endpoints.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", callback.redirectUri);
    authUrl.searchParams.set("scope", scopes.join(" "));
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (audience) authUrl.searchParams.set("audience", audience);

    console.log("Opening browser for login...");
    console.log(`If the browser doesn't open, visit:\n  ${authUrl.toString()}`);
    const [code] = await Promise.all([
      callback.code,
      openBrowser(authUrl.toString()).catch(() => console.error("Could not open a browser. Visit the address above.")),
    ]);

    const tokens = await exchangeCode(endpoints.tokenEndpoint, code, clientId, codeVerifier, callback.redirectUri);
    assertJwt(tokens.accessToken, audience);

    saveCredentials({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresIn ? Date.now() + tokens.expiresIn * 1000 : undefined,
      issuer,
      clientId,
    });
    saveConfig({ ...loadConfig(), oidcIssuer: issuer, clientId, oidcAudience: audience });
  } finally {
    callback.close();
  }

  console.log("Login successful!");
}

/**
 * Logout — clear stored credentials.
 */
export function logout(): void {
  clearCredentials();
  console.log("Logged out.");
}

/**
 * Show current user info by decoding the JWT payload.
 */
export function whoami(creds: Credentials | null, json: boolean): void {
  if (!creds) {
    console.log("Not logged in.");
    process.exitCode = 1;
    return;
  }

  // Decode JWT payload (no verification — just display)
  const parts = creds.accessToken.split(".");
  if (parts.length !== 3) {
    console.log("Invalid token format.");
    process.exitCode = 1;
    return;
  }

  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString()) as Record<string, unknown>;

  const config = loadConfig();

  if (json) {
    console.log(JSON.stringify({ user: payload, defaultProject: config.defaultProject ?? null }, null, 2));
  } else {
    if (payload.name) console.log(`Name:    ${payload.name}`);
    if (payload.email) console.log(`Email:   ${payload.email}`);
    if (payload.sub) console.log(`Subject: ${payload.sub}`);
    if (config.defaultProject) console.log(`Project: ${config.defaultProject}`);
  }
}
