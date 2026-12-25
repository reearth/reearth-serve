import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const CONFIG_DIR = process.env.REEARTH_SERVE_CONFIG_DIR ?? join(homedir(), ".config", "reearth-serve");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");
const CREDENTIALS_FILE = join(CONFIG_DIR, "credentials.json");
const SESSION_FILE = join(CONFIG_DIR, "session.json");

export interface Config {
  endpoint?: string;
  oidcIssuer?: string;
  clientId?: string;
  oidcAudience?: string;
  defaultProject?: string;
  defaultWorkspace?: string;
}

/** The keys `config set` takes. `project use` and `workspace use` set the others. */
export const SETTABLE_KEYS = ["oidcIssuer", "clientId", "oidcAudience"] as const;

export interface Credentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  /** The provider that issued the tokens. A refresh token goes back only there. */
  issuer?: string;
  clientId?: string;
}

function ensureDir(): void {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_FILE)) return {};
  return JSON.parse(readFileSync(CONFIG_FILE, "utf-8")) as Config;
}

export function saveConfig(config: Config): void {
  ensureDir();
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n");
}

/** Save one setting. An empty value removes it. */
export function setConfigValue(key: string, value: string): void {
  const known = SETTABLE_KEYS.find((k) => k === key);
  if (!known) throw new Error(`Unknown config key "${key}". Use one of: ${SETTABLE_KEYS.join(", ")}`);
  saveConfig({ ...loadConfig(), [known]: value || undefined });
}

/** The stored login, even when its access token has expired: its refresh token may still work. */
export function loadStoredCredentials(): Credentials | null {
  if (!existsSync(CREDENTIALS_FILE)) return null;
  const text = readFileSync(CREDENTIALS_FILE, "utf-8");
  // Older versions emptied the file on logout.
  if (!text.trim()) return null;
  return JSON.parse(text) as Credentials;
}

/** The stored login, or null when its access token has expired. */
export function loadCredentials(): Credentials | null {
  const creds = loadStoredCredentials();
  if (creds?.expiresAt && Date.now() > creds.expiresAt) return null;
  return creds;
}

export function saveCredentials(creds: Credentials): void {
  ensureDir();
  // `mode` applies only to a new file, so tighten an existing one before the tokens go in.
  if (existsSync(CREDENTIALS_FILE)) chmodSync(CREDENTIALS_FILE, 0o600);
  writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 });
}

export function clearCredentials(): void {
  rmSync(CREDENTIALS_FILE, { force: true });
}

export function loadSessionId(): string | null {
  if (!existsSync(SESSION_FILE)) return null;
  try {
    const data = JSON.parse(readFileSync(SESSION_FILE, "utf-8")) as { sessionId?: string };
    return data.sessionId ?? null;
  } catch {
    return null;
  }
}

export function saveSessionId(sessionId: string): void {
  ensureDir();
  writeFileSync(SESSION_FILE, JSON.stringify({ sessionId }) + "\n");
}

/** Load existing session ID, or generate and persist a new one. */
export function loadOrCreateSessionId(): string {
  const existing = loadSessionId();
  if (existing) return existing;
  const id = randomBytes(8).toString("hex");
  saveSessionId(id);
  return id;
}

