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
import { loadConfig, loadCredentials, saveCredentials, setConfigValue } from "./config";
import { commonHeaders } from "./helpers";

const CONFIG = join(configDir, "config.json");
const CREDENTIALS = join(configDir, "credentials.json");
const jwt = (sub: string) => new UnsecuredJWT({ sub }).encode();

/** A provider that, like Auth0, returns an opaque token unless an audience is requested. */
let provider: Server;
let issuer: string;
let scopesSupported: string[] | undefined;
let authorizeRequest: URLSearchParams | undefined;
let tokenRequests: URLSearchParams[];

beforeEach(async () => {
  scopesSupported = undefined;
  authorizeRequest = undefined;
  tokenRequests = [];
  provider = createServer(async (req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (body: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json({
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        scopes_supported: scopesSupported,
      });
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    tokenRequests.push(form);
    if (form.get("grant_type") === "refresh_token") return json({ access_token: jwt("renewed"), expires_in: 3600 });
    const offline = authorizeRequest?.get("scope")?.split(" ").includes("offline_access");
    json({
      access_token: authorizeRequest?.get("audience") ? jwt("user") : "opaque-token",
      expires_in: 3600,
      ...(offline ? { refresh_token: "refresh-1" } : {}),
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
  expect(loadCredentials()?.refreshToken).toBe("refresh-1");
});

test("an expired login is renewed with its refresh token", async () => {
  scopesSupported = ["offline_access"];
  await logIn({ audience: "api" });
  saveCredentials({ accessToken: jwt("user"), refreshToken: "refresh-1", expiresAt: Date.now() - 1000 });

  expect((await commonHeaders()).Authorization).toBe(`Bearer ${jwt("renewed")}`);
  expect(tokenRequests.at(-1)!.get("refresh_token")).toBe("refresh-1");
  expect(loadCredentials()?.refreshToken).toBe("refresh-1");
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
