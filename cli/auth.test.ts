import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { UnsecuredJWT } from "jose";

const configDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/serve-cli-auth-`);
  process.env.REEARTH_SERVE_CONFIG_DIR = dir;
  return dir;
});

import { login, logout, type LoginFlags } from "./auth";
import { loadConfig, loadCredentials, loadSessionId, saveCredentials, saveSessionId, setConfigValue } from "./config";
import { adoptSessionId, commonHeaders } from "./helpers";

const CONFIG = join(configDir, "config.json");
const CREDENTIALS = join(configDir, "credentials.json");
const jwt = (sub: string) => new UnsecuredJWT({ sub }).encode();

/** A provider that, like Auth0, returns an opaque token unless an audience is requested. */
let provider: Server;
let issuer: string;
let scopesSupported: string[] | undefined;
let authorizeRequest: URLSearchParams | undefined;
let tokenRequests: URLSearchParams[];
let issuedRefreshTokens = 0;
let refreshReply: Record<string, unknown>;
let authorizationEndpoint: string | undefined;

beforeEach(async () => {
  scopesSupported = undefined;
  authorizeRequest = undefined;
  tokenRequests = [];
  refreshReply = { access_token: jwt("renewed"), expires_in: 3600 };
  authorizationEndpoint = undefined;
  provider = createServer(async (req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (body: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json({
        authorization_endpoint: authorizationEndpoint ?? `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        scopes_supported: scopesSupported,
      });
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    tokenRequests.push(form);
    if (form.get("grant_type") === "refresh_token") return json(refreshReply);
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    if (authorizeRequest?.get("code_challenge_method") !== "S256" || authorizeRequest.get("code_challenge") !== challenge) {
      res.writeHead(400).end("invalid_grant");
      return;
    }
    const offline = authorizeRequest?.get("scope")?.split(" ").includes("offline_access");
    json({
      access_token: authorizeRequest?.get("audience") ? jwt("user") : "opaque-token",
      expires_in: 3600,
      ...(offline ? { refresh_token: `refresh-${++issuedRefreshTokens}` } : {}),
    });
  });
  await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
  issuer = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  provider.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(CONFIG, { force: true });
  rmSync(CREDENTIALS, { force: true });
});

afterAll(() => rmSync(configDir, { recursive: true, force: true }));

type Browser = (callback: (params: Record<string, string>, path?: string) => Promise<Response>, state: string) => Promise<unknown>;

const approve: Browser = (callback, state) => callback({ code: "code-1", state });

function logIn(flags: LoginFlags = {}, browser: Browser = approve, timeoutMs = 5000): Promise<void> {
  return login({ issuer, clientId: "cli", ...flags }, {
    port: 0,
    timeoutMs,
    openBrowser: (url) => {
      authorizeRequest = new URL(url).searchParams;
      const redirectUri = authorizeRequest.get("redirect_uri")!;
      return browser(
        (params, path = "/callback") => fetch(`${new URL(redirectUri).origin}${path}?${new URLSearchParams(params)}`),
        authorizeRequest.get("state")!,
      );
    },
  });
}

test("login requests the audience and saves it with the issuer and client id", async () => {
  await logIn({ audience: "https://serve.example" });

  expect(authorizeRequest!.get("audience")).toBe("https://serve.example");
  expect(loadCredentials()?.accessToken).toBe(jwt("user"));
  expect(loadConfig()).toEqual({ oidcIssuer: issuer, clientId: "cli", oidcAudience: "https://serve.example" });
});

test("the audience comes from the flag, then the environment, then the config", async () => {
  setConfigValue("oidcAudience", "from-config");
  await logIn();
  expect(authorizeRequest!.get("audience")).toBe("from-config");

  vi.stubEnv("REEARTH_SERVE_OIDC_AUDIENCE", "from-env");
  await logIn();
  expect(authorizeRequest!.get("audience")).toBe("from-env");

  await logIn({ audience: "from-flag" });
  expect(authorizeRequest!.get("audience")).toBe("from-flag");
});

test("an opaque access token fails the login, names --audience and saves nothing", async () => {
  await expect(logIn()).rejects.toThrow(/not a JWT.*--audience/);

  expect(authorizeRequest!.has("audience")).toBe(false);
  expect(existsSync(CREDENTIALS)).toBe(false);
  expect(existsSync(CONFIG)).toBe(false);
});

test("offline_access is requested only when the provider lists it", async () => {
  await logIn({ audience: "api" });
  expect(authorizeRequest!.get("scope")).toBe("openid email profile");

  scopesSupported = ["openid", "offline_access"];
  await logIn({ audience: "api" });
  expect(authorizeRequest!.get("scope")).toBe("openid email profile offline_access");
  expect(loadCredentials()?.refreshToken).toBe(`refresh-${issuedRefreshTokens}`);
});

/** Log in with a refresh token, then let the access token expire. */
async function expiredLogin() {
  scopesSupported = ["offline_access"];
  await logIn({ audience: "api" });
  const expired = { ...loadCredentials()!, expiresAt: Date.now() - 1000 };
  saveCredentials(expired);
  return expired;
}

test("an expired login is renewed with its refresh token", async () => {
  const expired = await expiredLogin();

  expect((await commonHeaders()).Authorization).toBe(`Bearer ${jwt("renewed")}`);
  expect(tokenRequests.at(-1)!.get("refresh_token")).toBe(expired.refreshToken);
  expect(loadCredentials()).toMatchObject({ refreshToken: expired.refreshToken, issuer, clientId: "cli" });
});

test("a rotated refresh token replaces the old one", async () => {
  await expiredLogin();
  refreshReply.refresh_token = "rotated";
  await commonHeaders();
  expect(loadCredentials()?.refreshToken).toBe("rotated");
});

test("a refresh token goes only to the provider that issued it", async () => {
  await expiredLogin();
  const other: (string | undefined)[] = [];
  const otherProvider = createServer((req, res) => {
    other.push(req.url);
    res.writeHead(404).end();
  });
  await new Promise<void>((done) => otherProvider.listen(0, "127.0.0.1", done));
  setConfigValue("oidcIssuer", `http://127.0.0.1:${(otherProvider.address() as AddressInfo).port}`);
  setConfigValue("clientId", "other");

  expect((await commonHeaders()).Authorization).toBe(`Bearer ${jwt("renewed")}`);
  otherProvider.close();
  expect(other).toEqual([]);
  expect(tokenRequests.at(-1)!.get("client_id")).toBe("cli");
});

test("a refresh reply without a JWT keeps the stored login and says that the command runs without it", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const reply of [{}, { access_token: "opaque-token" }]) {
    const expired = await expiredLogin();
    refreshReply = reply;
    expect((await commonHeaders()).Authorization).toBeUndefined();
    expect(JSON.parse(readFileSync(CREDENTIALS, "utf-8"))).toEqual(expired);
  }
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("login has expired"));
});

test("a failed renewal is tried once in a command", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await expiredLogin();
  refreshReply = {};
  await commonHeaders();
  await commonHeaders();
  expect(tokenRequests.filter((r) => r.get("grant_type") === "refresh_token")).toHaveLength(1);
});

test("each login has its own state, and the callback closes with it", async () => {
  const states: string[] = [];
  const redirects: string[] = [];
  for (let i = 0; i < 2; i++) {
    await logIn({ audience: "api" });
    states.push(authorizeRequest!.get("state")!);
    redirects.push(authorizeRequest!.get("redirect_uri")!);
  }
  expect(states[0]).not.toBe(states[1]);
  for (const uri of redirects) await expect(fetch(uri)).rejects.toThrow("fetch failed");
});

test("login goes on when no browser can be opened", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await logIn({ audience: "api" }, async (callback, state) => {
    setTimeout(() => void callback({ code: "code-1", state }), 20);
    throw new Error("spawn open ENOENT");
  });
  expect(loadCredentials()?.accessToken).toBe(jwt("user"));
});

test("an authorization endpoint that is not a web address is never opened", async () => {
  authorizationEndpoint = "file:///Applications/Example.app";
  await expect(logIn()).rejects.toThrow(/not a web address/);
  expect(authorizeRequest).toBeUndefined();
});

test("a callback with a missing or wrong state is refused and the login goes on", async () => {
  const refused: number[] = [];
  await logIn({ audience: "api" }, async (callback, state) => {
    refused.push((await callback({ code: "planted" })).status);
    refused.push((await callback({ code: "planted", state: "wrong" })).status);
    refused.push((await callback({ error: "access_denied", state: "wrong" })).status);
    refused.push((await callback({ code: "planted", state }, "/other")).status);
    refused.push((await callback({ code: "planted", state }, "//")).status);
    await callback({ code: "code-1", state });
  });

  expect(refused).toEqual([400, 400, 400, 404, 404]);
  expect(tokenRequests.map((r) => r.get("code"))).toEqual(["code-1"]);
});

test("a provider error reaches the terminal without control characters and is not echoed in the page", async () => {
  let page = "";
  const attempt = logIn({}, async (callback, state) => {
    const res = await callback({ error: "access_denied", error_description: "<b>no\u001b[2J</b>", state });
    page = await res.text();
  });

  await expect(attempt).rejects.toThrow("access_denied: <b>no [2J</b>");
  expect(page).not.toContain("<b>");
  expect(existsSync(CREDENTIALS)).toBe(false);
});

test("login times out with a message when the browser never answers", async () => {
  await expect(logIn({}, async () => {}, 50)).rejects.toThrow(/timed out/);
  expect(existsSync(CREDENTIALS)).toBe(false);
});

test("a busy callback port is reported", async () => {
  const port = (provider.address() as AddressInfo).port;
  await expect(login({ issuer, clientId: "cli" }, { port, openBrowser: async () => {} })).rejects.toThrow(`Port ${port} is in use`);
});

test.skipIf(process.platform === "win32")("the credentials file is readable by the user only, even when it existed before", async () => {
  await logIn({ audience: "api" });
  expect(statSync(CREDENTIALS).mode & 0o777).toBe(0o600);

  chmodSync(CREDENTIALS, 0o644);
  await logIn({ audience: "api" });
  expect(statSync(CREDENTIALS).mode & 0o777).toBe(0o600);
});

test("logout removes the tokens, and a file emptied by an older version reads as logged out", async () => {
  await logIn({ audience: "api" });
  logout();
  expect(existsSync(CREDENTIALS)).toBe(false);

  writeFileSync(CREDENTIALS, "");
  expect(loadCredentials()).toBeNull();
});

test("config set saves a known key, removes it when empty and rejects an unknown one", () => {
  setConfigValue("clientId", "cli");
  setConfigValue("oidcAudience", "api");
  expect(loadConfig()).toEqual({ clientId: "cli", oidcAudience: "api" });

  setConfigValue("oidcAudience", "");
  expect(JSON.parse(readFileSync(CONFIG, "utf-8"))).toEqual({ clientId: "cli" });
  expect(() => setConfigValue("audience", "api")).toThrow(/oidcAudience/);
});

test("a session the server issued is kept by what the request sent, not by the login saved now", () => {
  const issued = (id: string) => new Response(null, { headers: { "X-Session-Id": id } });
  saveSessionId("0123456789abcdef");
  saveCredentials({ accessToken: jwt("user") } as Parameters<typeof saveCredentials>[0]);
  adoptSessionId(issued("fedcba9876543210"), { "X-Session-Id": "0123456789abcdef" });
  expect(loadSessionId()).toBe("fedcba9876543210");
  adoptSessionId(issued("1111111111111111"), { Authorization: "Bearer t" });
  expect(loadSessionId()).toBe("fedcba9876543210");
});
